import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type ConsolePage, markup } from "../src/index.js";
import { openBrowser, openVisitor } from "./support/console-browser.js";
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
		const visitor = await openVisitor(browser, {
			width,
			height,
			colorScheme,
		});
		const { page } = visitor;
		await visitor.open(`${world.origin}/console/notes`);
		await visitor.inspect();
		await visitor.follow("Continue with example");
		await visitor.heading("Notes");
		await visitor.inspect();
		await visitor.follow("Skip to content");
		await visitor.tabTo("Note");
		await visitor.type(`from ${device} <b>`);
		await visitor.enter();
		await page.getByText(`from ${device} <b>`).waitFor();
		await visitor.follow("Other");
		await visitor.heading("Other");
		expect(await page.locator("[aria-current=page]").textContent()).toBe(
			"Other",
		);
		await visitor.follow("Sign out");
		await visitor.heading("Sign in");
		await visitor.open(`${world.origin}/console/notes`);
		await visitor.heading("Sign in");
		expect(visitor.problems).toEqual([]);
		await visitor.close();
	},
	60_000,
);

it("waits for the page an action leads to, however late it opens", async () => {
	const visitor = await openVisitor(browser, {
		width: 1280,
		height: 900,
		colorScheme: "light",
	});
	const { page } = visitor;
	const submitted = Array.from({ length: 2 }, () =>
		Promise.withResolvers<void>(),
	);
	const released = submitted.map(() => Promise.withResolvers<void>());
	let submissions = 0;
	await page.exposeFunction("held", () => {
		const submission = submissions++;
		submitted[submission]?.resolve();
		return released[submission]?.promise;
	});
	await page.addInitScript(`addEventListener("submit", async (event) => {
		event.preventDefault();
		await held();
		event.target.submit();
	})`);
	await visitor.open(`${world.origin}/console/notes`);
	await visitor.follow("Continue with example");
	await visitor.heading("Notes");
	const shown = () => page.locator("main li").count();
	const before = await shown();

	await visitor.tabTo("Note");
	await visitor.type("first");
	let settled = false;
	const entered = visitor.enter().then(() => {
		settled = true;
	});
	await submitted[0]?.promise;
	expect(await shown()).toBe(before);
	expect(settled).toBe(false);
	released[0]?.resolve();
	await entered;
	expect(await shown()).toBe(before + 1);

	await page.getByLabel("Note").fill("second");
	await page.getByLabel("Note").press("Enter");
	expect(await shown()).toBe(before + 1);
	await submitted[1]?.promise;
	await visitor.close();
}, 60_000);
