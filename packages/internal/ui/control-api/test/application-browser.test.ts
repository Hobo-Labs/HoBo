import axe from "axe-core";
import { type Browser, chromium, type Page } from "playwright";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";
import {
	openApplicationWorld,
	ownerStates,
} from "./support/application-world.js";

declare global {
	interface Window {
		axe: typeof axe;
	}
}

let browser: Browser;
let world: Awaited<ReturnType<typeof openApplicationWorld>>;
beforeAll(async () => {
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	browser = await chromium.launch(executablePath ? { executablePath } : {});
}, 60_000);
afterAll(() => browser?.close());
beforeEach(async () => {
	world = await openApplicationWorld();
});
afterEach(() => world.close());

async function open(width: number, height: number) {
	const context = await browser.newContext({ viewport: { width, height } });
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	return page;
}
const observed = (page: Page) =>
	page.getByText(/^Result · (observed|diagnosed)$/u).waitFor();
const text = (page: Page, id: string) => page.locator(`#${id}`).textContent();

async function tabTo(page: Page, id: string) {
	for (let step = 0; step < 60; step++) {
		if (await page.evaluate((id) => document.activeElement?.id === id, id))
			return;
		await page.keyboard.press("Tab");
	}
	throw new Error(`Keyboard focus never reached ${id}`);
}
async function press(page: Page, id: string) {
	await tabTo(page, id);
	await page.keyboard.press("Enter");
}

describe.each([
	["desktop", 1280, 900],
	["phone", 390, 844],
] as const)("%s", (_, width, height) => {
	it("renders every owner state and never runs a change on refresh", async () => {
		const page = await open(width, height);
		await page.goto(world.url);
		for (const { application, label, next, opens } of ownerStates) {
			world.state.application = application;
			await page.getByRole("button", { name: "Refresh status" }).click();
			await observed(page);
			expect(await text(page, "health")).toBe(label);
			expect(await text(page, "next")).toMatch(next);
			expect(await page.locator("#open").isVisible()).toBe(opens);
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
			).toBeLessThanOrEqual(width);
		}
		expect(await text(page, "charges")).toContain("USD 4.50 a month");
		expect(await text(page, "charges")).toContain(
			"Unknown. Check with the provider.",
		);
		expect(await page.locator("#context").isVisible()).toBe(false);
		await page.locator("#advanced > summary").click();
		await page.evaluate(axe.source);
		const { violations } = await page.evaluate(() => window.axe.run());
		expect(violations.map(({ id }) => id)).toEqual([]);
		expect(world.executed).toEqual([]);
	}, 60_000);
});

it("pauses by keyboard, reconnects after a lost result and resumes", async () => {
	const page = await open(1280, 900);
	await page.goto(world.url);
	await observed(page);
	await press(page, "pause");
	expect(await page.locator("#action").inputValue()).toBe("pause");
	await page.keyboard.press("Enter");
	await page.getByText("Result · proposed", { exact: true }).waitFor();
	await press(page, "approve");
	await page.getByText("Result · approved", { exact: true }).waitFor();
	let online = true;
	await page.route("**/v1/operations", async (route) => {
		const { intent } = route.request().postDataJSON();
		if (intent === "execute") {
			await route.fetch();
			online = false;
			return route.abort();
		}
		if (intent === "inspect" && !online) return route.abort();
		return route.continue();
	});
	await press(page, "execute");
	await page.getByText(/The result is uncertain/u).waitFor();
	expect(world.executed).toEqual(["pause"]);
	await page.reload();
	await page.getByText(/The result is uncertain/u).waitFor();
	online = true;
	await page.reload();
	await page.getByText("Result · recovered", { exact: true }).waitFor();
	expect(await text(page, "phase")).toContain("Pause verified");
	expect(new URL(page.url()).hash).toBe("");
	expect(world.executed).toEqual(["pause"]);
	await press(page, "status");
	await observed(page);
	expect(await text(page, "health")).toBe("Stopped");
	expect(await text(page, "next")).toContain("Plan a resume");
	expect(await page.locator("#pause").isVisible()).toBe(false);
	await page.unroute("**/v1/operations");
	await press(page, "resume");
	await page.keyboard.press("Enter");
	await page.getByText("Result · proposed", { exact: true }).waitFor();
	await press(page, "approve");
	await page.getByText("Result · approved", { exact: true }).waitFor();
	await press(page, "execute");
	await page.getByText("Result · recovered", { exact: true }).waitFor();
	expect(world.executed).toEqual(["pause", "resume"]);
}, 60_000);
