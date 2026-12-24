import { existsSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject, JsonValue } from "@hobo/core/json";
import { isJsonObject } from "@hobo-labs/core/json-value";
import { type Browser, chromium, type FrameLocator } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	CAPTURE_SECRET_TOOL,
	createSecretCaptureApp,
	renderSecretCaptureHtml,
	type SecretCaptureOutcome,
	SUBMIT_SECRET_VALUE_TOOL,
} from "../src/index.js";
import { memoryConnector, SPECS, synthetic } from "./secret-capture-support.js";

declare global {
	interface Window {
		answerToolCall(call: JsonValue): Promise<JsonObject>;
	}
}

const APPS = { apps: true, formElicitation: false, urlElicitation: false };
const HOST_PAGE = "https://mcp-host.test/";
const SECRET_NAME = "HOBO_CI_WEBHOOK_SECRET";
const SANDBOXES = [
	"allow-scripts allow-same-origin",
	"allow-scripts allow-same-origin allow-forms",
];

const installedChromium = [
	process.env.PLAYWRIGHT_CHROMIUM_PATH ?? "",
	chromium.executablePath(),
	join(process.env.PLAYWRIGHT_BROWSERS_PATH ?? "", "chromium"),
	"/usr/bin/chromium",
].find((path) => existsSync(path));

function toolResult(outcome: SecretCaptureOutcome): JsonObject {
	if (outcome.kind !== "result") throw new Error("expected a tool result");
	return JSON.parse(JSON.stringify(outcome.result));
}

const SENDS: readonly (readonly [
	string,
	(form: FrameLocator) => Promise<void>,
])[] = [
	["a click", (form) => form.getByRole("button", { name: "Store it" }).click()],
	[
		"Enter in the field",
		(form) => form.getByLabel(/^Value of/u).press("Enter"),
	],
	[
		"Space on the button",
		(form) => form.getByRole("button", { name: "Store it" }).press("Space"),
	],
];

describe.skipIf(installedChromium === undefined)(
	"the capture form in an MCP Apps host's frame",
	{ timeout: 60_000 },
	() => {
		let browser: Browser;
		beforeAll(async () => {
			browser = await chromium.launch({
				executablePath: installedChromium,
				args: ["--no-sandbox"],
				timeout: 45_000,
			});
		}, 60_000);
		afterAll(() => browser?.close());

		async function framed(sandbox: string) {
			const store = memoryConnector();
			const app = createSecretCaptureApp({
				specs: SPECS,
				connector: store.connector,
			});
			const shown = toolResult(
				await app.callTool(CAPTURE_SECRET_TOOL, { name: SECRET_NAME }, APPS),
			);
			const calls: JsonValue[] = [];
			let answering = Promise.resolve();
			const page = await browser.newPage();
			await page.route(HOST_PAGE, (route) =>
				route.fulfill({
					contentType: "text/html",
					body: `<!doctype html><iframe sandbox="${sandbox}"></iframe>`,
				}),
			);
			await page.exposeFunction("answerToolCall", async (call: JsonValue) => {
				calls.push(call);
				await answering;
				return toolResult(
					await app.callTool(
						SUBMIT_SECRET_VALUE_TOOL,
						isJsonObject(call) && isJsonObject(call.arguments)
							? call.arguments
							: {},
						APPS,
					),
				);
			});
			await page.goto(HOST_PAGE);
			await page.evaluate(
				({ html, result }) => {
					const frame = document.querySelector("iframe");
					const toView = (message: JsonObject) =>
						frame?.contentWindow?.postMessage(
							{ jsonrpc: "2.0", ...message },
							"*",
						);
					window.addEventListener("message", async ({ data }) => {
						if (data.method === "ui/initialize")
							toView({ id: data.id, result: {} });
						if (data.method === "ui/notifications/initialized")
							toView({
								method: "ui/notifications/tool-result",
								params: result,
							});
						if (data.method === "tools/call")
							toView({
								id: data.id,
								result: await window.answerToolCall(data.params),
							});
					});
					if (frame) frame.srcdoc = html;
				},
				{ html: renderSecretCaptureHtml({ mode: "mcp-app" }), result: shown },
			);
			const form = page.frameLocator("iframe");
			await form.getByRole("button", { name: "Store it" }).waitFor();
			return {
				form,
				calls,
				holdAnswers() {
					let release = () => {};
					answering = new Promise((resolve) => {
						release = resolve;
					});
					return release;
				},
				stored: async () => {
					const read = await store.runtime.access(SECRET_NAME);
					return read.status === "ok" ? read.material : undefined;
				},
				close: async () => {
					await page.close();
					await app.close();
				},
			};
		}

		describe.each(SANDBOXES)("sandbox: %s", (sandbox) => {
			it.each(SENDS)("stores the value on %s", async (_how, send) => {
				const view = await framed(sandbox);
				const value = synthetic("SYNTHETIC-webhook", 24);
				await view.form.getByLabel(/^Value of/u).fill(value);
				await send(view.form);
				await view.form.getByRole("status").waitFor();
				expect(await view.form.getByRole("status").textContent()).toBe(
					"Stored in the secret store. You can close this.",
				);
				expect(await view.stored()).toBe(value);
				await view.close();
			});

			it("says what is missing and returns to the field when it is empty", async () => {
				const view = await framed(sandbox);
				await view.form.getByRole("button", { name: "Store it" }).click();
				expect(await view.form.getByRole("alert").textContent()).toBe(
					"Enter the value first.",
				);
				expect(
					await view.form
						.getByLabel(/^Value of/u)
						.evaluate((field) => field === document.activeElement),
				).toBe(true);
				expect(view.calls).toEqual([]);
				await view.close();
			});

			it("sends one value however often the owner presses", async () => {
				const view = await framed(sandbox);
				const release = view.holdAnswers();
				await view.form
					.getByLabel(/^Value of/u)
					.fill(synthetic("SYNTHETIC-webhook", 24));
				await view.form.getByRole("button", { name: "Store it" }).dblclick();
				await view.form.getByLabel(/^Value of/u).fill("another value");
				await view.form.getByLabel(/^Value of/u).press("Enter");
				release();
				await view.form.getByRole("status").waitFor();
				expect(view.calls).toHaveLength(1);
				await view.close();
			});

			it("returns to the field with the reason after a refusal", async () => {
				const view = await framed(sandbox);
				const field = view.form.getByLabel(/^Value of/u);
				await field.fill("short");
				await field.press("Enter");
				await view.form.getByRole("alert").waitFor();
				await expect
					.poll(() =>
						field.evaluate((input) => input === document.activeElement),
					)
					.toBe(true);
				const value = synthetic("SYNTHETIC-webhook", 24);
				await field.fill(value);
				await field.press("Enter");
				await view.form.getByRole("status").waitFor();
				expect(await view.stored()).toBe(value);
				await view.close();
			});
		});
	},
);
