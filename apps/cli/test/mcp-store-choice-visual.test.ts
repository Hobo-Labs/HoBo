import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium, type FrameLocator } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JsonObject } from "../src/json.js";
import {
	createStoreChoiceApp,
	renderStoreChoiceHtml,
} from "../src/mcp-store-choice.js";
import { OwnerWriteGuardUnavailableError } from "../src/owner-write-guard.js";

const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
const installedChromium = [
	process.env.PLAYWRIGHT_CHROMIUM_PATH ?? "",
	chromium.executablePath(),
	...(browsersPath ? [join(browsersPath, "chromium")] : []),
	"/usr/bin/chromium",
].find((path) => existsSync(path));
const skipVisualTest =
	browsersPath === undefined && installedChromium === undefined;

async function launchChromium(): Promise<Browser> {
	const options = {
		headless: true,
		args: ["--no-sandbox"],
		timeout: 45_000,
	};
	if (process.env.PLAYWRIGHT_CHROMIUM_PATH || browsersPath === undefined)
		return chromium.launch({ ...options, executablePath: installedChromium });
	try {
		return await chromium.launch(options);
	} catch (error) {
		if (
			installedChromium === undefined ||
			!String(error).includes("Executable doesn't exist")
		)
			throw error;
		return chromium.launch({ ...options, executablePath: installedChromium });
	}
}

describe.skipIf(skipVisualTest)("store selection form", () => {
	it("shows the unavailable-store message at desktop and narrow widths", async () => {
		const app = createStoreChoiceApp({
			locatorFor: () => ({
				read: async () => ({}),
				write: async () => undefined,
				onOwnerChoice: () => {
					throw new OwnerWriteGuardUnavailableError();
				},
			}),
		});
		let step = 0;
		const result = await app.callTool(
			"choose_secret_store",
			{ family: "cd", cwd: "/synthetic/project" },
			{ formElicitation: true, apps: false },
			async () => ({
				action: "accept",
				content: step++ === 0 ? { store: "bitwarden" } : {},
			}),
		);
		const content = result.content.find((item) => item.type === "text");
		if (content?.type !== "text") throw new Error("No status message.");
		const browser = await launchChromium();
		try {
			for (const viewport of [
				{ width: 1440, height: 900 },
				{ width: 390, height: 844 },
			]) {
				const page = await browser.newPage({ viewport });
				await page.setContent(renderStoreChoiceHtml());
				await page.evaluate((message) => {
					window.addEventListener("message", (event) => {
						const input = event.data;
						if (input?.method === "tools/call")
							window.postMessage(
								{
									jsonrpc: "2.0",
									id: input.id,
									result: {
										isError: true,
										content: [{ type: "text", text: message }],
									},
								},
								"*",
							);
					});
					window.postMessage(
						{
							jsonrpc: "2.0",
							method: "ui/notifications/tool-input",
							params: {
								arguments: { family: "cd", cwd: "/synthetic/project" },
							},
						},
						"*",
					);
					window.postMessage(
						{
							jsonrpc: "2.0",
							method: "ui/notifications/tool-result",
							params: { _meta: { hoboChoiceTicket: "fixture-ticket" } },
						},
						"*",
					);
				}, content.text);
				await page.locator('input[value="bitwarden"]').check();
				await page.locator('button[type="submit"]').click();
				await page.waitForFunction(
					(message) => document.querySelector("#say")?.textContent === message,
					content.text,
				);
				expect(await page.locator("#say").allInnerTexts()).toEqual([
					content.text,
				]);
				expect(
					await page.evaluate(() => document.documentElement.scrollWidth),
				).toBeLessThanOrEqual(viewport.width);
				await page.close();
			}
		} finally {
			await browser.close();
		}
	}, 60_000);

	it("shows only the selected store's fields without overflowing mobile", async () => {
		const browser = await launchChromium();
		try {
			const page = await browser.newPage({
				viewport: { width: 390, height: 844 },
			});
			await page.setContent(renderStoreChoiceHtml());
			for (const store of ["infisical", "1password", "bitwarden"]) {
				await page.locator(`input[value="${store}"]`).check();
				for (const field of await page.locator("[data-for]").all())
					expect(await field.isVisible()).toBe(
						(await field.getAttribute("data-for")) === store,
					);
			}
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
			).toBeLessThanOrEqual(390);
		} finally {
			await browser.close();
		}
	}, 60_000);

	it("submits the project received from the host with the selected store", async () => {
		const browser = await launchChromium();
		try {
			const page = await browser.newPage();
			await page.setContent(renderStoreChoiceHtml());
			expect(await page.locator('button[type="submit"]').isDisabled()).toBe(
				true,
			);
			expect(
				await page
					.locator('button[type="submit"]')
					.evaluate((button) => getComputedStyle(button).opacity),
			).toBe("0.45");
			await page.evaluate(() => {
				window.addEventListener("message", (event) => {
					if (event.data?.method === "tools/call")
						document.body.dataset.submitted = JSON.stringify(
							event.data.params.arguments,
						);
				});
				window.postMessage(
					{
						jsonrpc: "2.0",
						method: "ui/notifications/tool-input",
						params: {
							arguments: { family: "ci", cwd: "/synthetic/project-b" },
						},
					},
					"*",
				);
				window.postMessage(
					{
						jsonrpc: "2.0",
						method: "ui/notifications/tool-result",
						params: { _meta: { hoboChoiceTicket: "fixture-ticket" } },
					},
					"*",
				);
			});
			await page.locator('input[value="infisical"]').check();
			await page
				.locator('input[name="INFISICAL_PROJECT_ID"]')
				.fill("fixture-project");
			await page.locator('button[type="submit"]').click();
			await page.waitForFunction(() =>
				Boolean(document.body.dataset.submitted),
			);
			const submitted = await page.evaluate(
				() => document.body.dataset.submitted,
			);
			expect(JSON.parse(submitted ?? "null")).toMatchObject({
				family: "ci",
				choiceTicket: "fixture-ticket",
				cwd: "/synthetic/project-b",
				store: "infisical",
				INFISICAL_PROJECT_ID: "fixture-project",
			});
		} finally {
			await browser.close();
		}
	}, 60_000);
});

declare global {
	interface Window {
		answerToolCall(call: JsonObject): Promise<JsonObject>;
	}
}

const CONNECTED = {
	isError: false,
	content: [{ type: "text", text: "Connected." }],
	structuredContent: { status: "established" },
};
const REFUSED = {
	isError: true,
	content: [{ type: "text", text: "Not connected. Try again." }],
};
const useStore = (form: FrameLocator) =>
	form.getByRole("button", { name: "Use this store" });
const infisical = (form: FrameLocator) =>
	form.getByRole("radio", { name: /^Infisical/u });
const projectId = (form: FrameLocator) =>
	form.getByLabel("Infisical project ID");

describe.skipIf(skipVisualTest)(
	"store selection form in an MCP Apps host's frame",
	{ timeout: 60_000 },
	() => {
		let browser: Browser;
		beforeAll(async () => {
			browser = await launchChromium();
		}, 60_000);
		afterAll(() => browser?.close());

		async function framed(
			sandbox: string,
			answers: (() => Promise<JsonObject>)[] = [],
		) {
			const calls: JsonObject[] = [];
			const page = await browser.newPage();
			await page.setContent(`<iframe sandbox="${sandbox}"></iframe>`);
			await page.exposeFunction("answerToolCall", (call: JsonObject) => {
				calls.push(call);
				return answers.shift()?.() ?? CONNECTED;
			});
			await page.evaluate((html) => {
				const frame = document.querySelector("iframe");
				const toView = (message: JsonObject) =>
					frame?.contentWindow?.postMessage(
						{ jsonrpc: "2.0", ...message },
						"*",
					);
				window.addEventListener("message", async ({ data }) => {
					if (data.method === "ui/initialize")
						toView({ id: data.id, result: {} });
					if (data.method === "ui/notifications/initialized") {
						toView({
							method: "ui/notifications/tool-input",
							params: { arguments: { family: "ci", cwd: "/synthetic" } },
						});
						toView({
							method: "ui/notifications/tool-result",
							params: { _meta: { hoboChoiceTicket: "fixture-ticket" } },
						});
					}
					if (data.method === "tools/call")
						toView({
							id: data.id,
							result: await window.answerToolCall(data.params),
						});
				});
				if (frame) frame.srcdoc = html;
			}, renderStoreChoiceHtml());
			const form = page.frameLocator("iframe");
			await useStore(form).click({ trial: true, timeout: 10_000 });
			expect(await useStore(form).isEnabled()).toBe(true);
			expect(calls).toHaveLength(0);
			return { form, calls, close: () => page.close() };
		}

		const saysInStatus = (form: FrameLocator) =>
			expect.poll(() => form.getByRole("status").textContent());

		describe.each([
			"allow-scripts allow-same-origin",
			"allow-scripts allow-same-origin allow-forms",
		])("sandbox: %s", (sandbox) => {
			it.each([
				["a click", (form: FrameLocator) => useStore(form).click()],
				[
					"Enter in a field",
					(form: FrameLocator) => projectId(form).press("Enter"),
				],
				[
					"Enter on a store",
					(form: FrameLocator) => infisical(form).press("Enter"),
				],
				[
					"Space on the button",
					(form: FrameLocator) => useStore(form).press("Space"),
				],
			])("sends the choice on %s", async (_how, send) => {
				const view = await framed(sandbox);
				await infisical(view.form).press("Space");
				await projectId(view.form).fill("fixture-project");
				await send(view.form);
				await saysInStatus(view.form).toBe("Connected.");
				expect(view.calls).toMatchObject([
					{
						name: "submit_store_choice",
						arguments: {
							choiceTicket: "fixture-ticket",
							store: "infisical",
							INFISICAL_PROJECT_ID: "fixture-project",
						},
					},
				]);
				await view.close();
			});

			it("shows the browser's own message when no store is picked", async () => {
				const view = await framed(sandbox);
				await useStore(view.form).click();
				expect(
					await infisical(view.form).evaluate(
						(radio) => radio === document.activeElement,
					),
				).toBe(true);
				expect(view.calls).toEqual([]);
				await view.close();
			});

			it("sends one choice however often the owner presses", async () => {
				let release = () => {};
				const held = new Promise<void>((resolve) => {
					release = resolve;
				});
				const view = await framed(sandbox, [() => held.then(() => CONNECTED)]);
				await infisical(view.form).check();
				await useStore(view.form).dblclick();
				await projectId(view.form).press("Enter");
				release();
				await saysInStatus(view.form).toBe("Connected.");
				await projectId(view.form).press("Enter");
				expect(await useStore(view.form).isDisabled()).toBe(true);
				expect(view.calls).toHaveLength(1);
				await view.close();
			});

			it("returns to the button with the reason after a refusal", async () => {
				const view = await framed(sandbox, [async () => REFUSED]);
				await infisical(view.form).check();
				await useStore(view.form).press("Enter");
				await saysInStatus(view.form).toBe("Not connected. Try again.");
				expect(
					await useStore(view.form).evaluate(
						(button) => button === document.activeElement,
					),
				).toBe(true);
				await useStore(view.form).press("Enter");
				await saysInStatus(view.form).toBe("Connected.");
				expect(view.calls).toHaveLength(2);
				await view.close();
			});
		});
	},
);
