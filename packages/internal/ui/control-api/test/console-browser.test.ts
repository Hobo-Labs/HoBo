import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type ConsolePage, markup } from "../src/index.js";
import { inspect, openBrowser, tabTo } from "./support/console-browser.js";
import { openConsoleWorld } from "./support/console-world.js";

const saved: string[] = [];
const pages: ConsolePage[] = [
	{
		path: "/console/notes",
		navigation: "Notes",
		get: async ({ form }) => ({
			title: "Notes",
			body: markup`<ul class="list">${saved.map((note) => markup`<li>${note}</li>`)}</ul>${form("/console/notes", markup`<label>Note<input name="note" required></label><button class="primary">Add</button>`, "row")}`,
		}),
		async post(_request, fields) {
			saved.push(fields.get("note") ?? "");
			return { redirect: "/console/notes" };
		},
	},
	{
		path: "/console/other",
		navigation: "Other",
		get: async () => ({ title: "Other", body: markup`<p>Nothing here</p>` }),
	},
];

let browser: Browser;
let world: Awaited<ReturnType<typeof openConsoleWorld>>;
beforeAll(async () => {
	browser = await openBrowser();
	world = await openConsoleWorld(pages, { ada: ["acme", "globex"] });
}, 60_000);
afterAll(async () => {
	await browser?.close();
	await world?.close();
});

it.each([
	["desktop", 1280, 900, "light"],
	["phone", 320, 640, "dark"],
] as const)(
	"works by keyboard on a %s",
	async (device, width, height, colorScheme) => {
		const context = await browser.newContext({
			viewport: { width, height },
			colorScheme,
		});
		const page = await context.newPage();
		const problems: string[] = [];
		page.on("console", (message) => {
			if (message.type() === "error") problems.push(message.text());
		});
		await page.goto(`${world.origin}/console/notes`);
		await inspect(page, width);
		await tabTo(page, "Continue with example");
		await page.keyboard.press("Enter");
		await page.getByRole("heading", { name: "Notes" }).waitFor();
		await inspect(page, width);
		await tabTo(page, "Skip to content");
		await page.keyboard.press("Enter");
		await tabTo(page, "Note");
		await page.keyboard.type(`from ${device} <b>`);
		await page.keyboard.press("Enter");
		await page.getByText(`from ${device} <b>`).waitFor();
		await tabTo(page, "Other");
		await page.keyboard.press("Enter");
		await page.getByRole("heading", { name: "Other" }).waitFor();
		expect(await page.locator("[aria-current=page]").textContent()).toBe(
			"Other",
		);
		await tabTo(page, "Sign out");
		await page.keyboard.press("Enter");
		await page.getByRole("heading", { name: "Sign in" }).waitFor();
		await page.goto(`${world.origin}/console/notes`);
		await page.getByRole("heading", { name: "Sign in" }).waitFor();
		expect(problems).toEqual([]);
		await context.close();
	},
	60_000,
);
