import axe from "axe-core";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openAccessWorld } from "./support/access-world.js";

declare global {
	interface Window {
		axe: typeof axe;
	}
}

let browser: Browser;
beforeAll(async () => {
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	browser = await chromium.launch(executablePath ? { executablePath } : {});
}, 60_000);
afterAll(() => browser?.close());

async function open(width: number) {
	const world = await openAccessWorld();
	const context = await browser.newContext({
		viewport: { width, height: 900 },
	});
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	await page.clock.install();
	const requested: string[] = [];
	page.on("request", (request) => requested.push(request.url()));
	await page.goto(world.url);
	const button = (name: string) =>
		page.getByRole("button", { name, exact: true });
	const value = page.getByLabel("Sign-in value", { exact: true });
	const focused = () => page.evaluate(() => document.activeElement?.id);
	const traces = async () =>
		JSON.stringify([
			requested,
			await context.storageState(),
			await page.evaluate(() => [
				location.href,
				history.state,
				{ ...sessionStorage },
				document.documentElement.outerHTML,
			]),
		]);
	return { button, context, focused, page, traces, value, world };
}

it.each([390, 1440])(
	"hands the value over once by keyboard at %i px and leaves no trace",
	async (width) => {
		const { button, focused, page, traces, value, world } = await open(width);
		try {
			await button("Get sign-in value").focus();
			await page.keyboard.press("Enter");
			await button("Show it once").waitFor();
			await expect.poll(focused).toBe("access-show");
			expect(await page.locator("#access-help").textContent()).toContain(
				"https://assistant.example.org",
			);
			expect(world.handoff.revealed).toBe(0);
			await page.keyboard.press("Enter");
			await value.waitFor();
			expect(await value.textContent()).toBe(world.handoff.value);
			await expect.poll(focused).toBe("access-copy");
			await page.evaluate(axe.source);
			const { violations } = await page.evaluate(() => window.axe.run());
			expect(violations.map(({ id }) => id)).toEqual([]);
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
			).toBeLessThanOrEqual(width);
			await page.keyboard.press("Enter");
			await page.getByText("Clear your clipboard").waitFor();
			expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
				world.handoff.value,
			);
			expect(
				await page
					.getByRole("link", { name: "Open my Assistant" })
					.getAttribute("href"),
			).toMatch(/^https:\/\/assistant\.example\.org\/?$/u);
			await page.evaluate(() =>
				document.dispatchEvent(new Event("visibilitychange")),
			);
			expect(await value.isVisible()).toBe(true);
			await page.clock.setSystemTime(Date.now() + 3_600_000);
			await page.evaluate(() =>
				document.dispatchEvent(new Event("visibilitychange")),
			);
			await page.locator("#access-help", { hasText: "HoBo hid" }).waitFor();
			expect(await value.isVisible()).toBe(false);
			expect(await traces()).not.toContain(world.handoff.value);
		} finally {
			await page.context().close();
			await world.close();
		}
	},
	60_000,
);

it("drops the value on refresh and explains a spent handoff", async () => {
	const { button, page, traces, value, world } = await open(1440);
	try {
		await button("Get sign-in value").click();
		await button("Show it once").click();
		await value.waitFor();
		await button("Refresh status").click();
		await button("Get sign-in value").waitFor();
		expect(await traces()).not.toContain(world.handoff.value);

		await button("Get sign-in value").click();
		world.handoff.spend();
		await button("Show it once").click();
		await page.getByText("already shown, or it expired").waitFor();
		expect(await value.isVisible()).toBe(false);
		expect(world.handoff.revealed).toBe(1);

		world.handoff.refusal = "store_unavailable";
		await button("Get sign-in value").click();
		await page.getByText("could not read the sign-in value").waitFor();
	} finally {
		await page.context().close();
		await world.close();
	}
}, 60_000);

it("offers nothing while the application is not open", async () => {
	const { page, world } = await open(1440);
	try {
		await page.locator("#access").waitFor();
		world.state.application = { tls: "failed" };
		world.state.condition = "certificate-expired";
		await page.getByRole("button", { name: "Refresh status" }).click();
		await page.getByText("Do not sign in").first().waitFor();
		expect(await page.locator("#access").isVisible()).toBe(false);
	} finally {
		await page.context().close();
		await world.close();
	}
}, 60_000);
