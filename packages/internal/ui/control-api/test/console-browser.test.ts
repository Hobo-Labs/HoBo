import axe from "axe-core";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type ConsolePage, markup } from "../src/index.js";
import { openConsoleWorld } from "./support/console-world.js";

declare global {
	interface Window {
		axe: typeof axe;
	}
}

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
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	browser = await chromium.launch(executablePath ? { executablePath } : {});
	world = await openConsoleWorld(pages, { ada: ["acme", "globex"] });
}, 60_000);
afterAll(async () => {
	await browser?.close();
	await world?.close();
});

async function tabTo(page: Page, name: string) {
	for (let step = 0; step < 30; step++) {
		await page.keyboard.press("Tab");
		const focused = page.locator(":focus");
		if ((await focused.count()) === 0) continue;
		const outline = await focused.evaluate(
			(element) => getComputedStyle(element).outlineStyle,
		);
		expect(outline).toBe("solid");
		const label = await focused.evaluate(
			(element) =>
				(element instanceof HTMLInputElement
					? element.labels?.[0]?.textContent
					: element.textContent) ?? "",
		);
		if (label.trim() === name) return;
	}
	throw new Error(`Keyboard focus never reached ${name}`);
}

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
		const inspect = async () => {
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
			).toBeLessThanOrEqual(width);
			const { violations } = (await page.evaluate(
				`(() => { ${axe.source}; return window.axe.run() })()`,
			)) as Awaited<ReturnType<typeof axe.run>>;
			expect(violations.map(({ id }) => id)).toEqual([]);
		};
		await page.goto(`${world.origin}/console/notes`);
		await inspect();
		await tabTo(page, "Continue with example");
		await page.keyboard.press("Enter");
		await page.getByRole("heading", { name: "Notes" }).waitFor();
		await inspect();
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
