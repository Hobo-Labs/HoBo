import axe from "axe-core";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openInstallationWorld } from "./support/installation-world.js";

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

async function open(width = 1440) {
	const context = await browser.newContext({
		viewport: { width, height: 900 },
	});
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	return page;
}
const button = (page: Page, name: string) =>
	page.getByRole("button", { name, exact: true });
const health = (page: Page, value: string) =>
	page.locator("#health", { hasText: value }).waitFor();
async function press(page: Page, id: string) {
	for (let step = 0; step < 60; step++) {
		if (await page.evaluate((id) => document.activeElement?.id === id, id))
			return page.keyboard.press("Enter");
		await page.keyboard.press("Tab");
	}
	throw new Error(`Keyboard focus never reached ${id}`);
}
async function accessible(page: Page, width: number) {
	await page.evaluate(axe.source);
	const { violations } = await page.evaluate(() => window.axe.run());
	expect(violations.map(({ id }) => id)).toEqual([]);
	expect(
		await page.evaluate(() => document.documentElement.scrollWidth),
	).toBeLessThanOrEqual(width);
}

describe.each([390, 1440])("at %i px", (width) => {
	it("installs by keyboard, survives a reload, recovers and offers the application", async () => {
		const world = await openInstallationWorld();
		try {
			const page = await open(width);
			await page.goto(`${world.url}?app=assistant`);
			await health(page, "Not installed");
			expect(new URL(page.url()).search).toBe("");
			expect(await page.locator("#message").textContent()).toBe(
				"Not installed",
			);
			expect(await page.locator("#install-charges").textContent()).toContain(
				"Possible charges · None",
			);
			expect(await page.locator("#install-terms li").allTextContents()).toEqual(
				["It downloads 1.3 GB.", "Only this computer can open it."],
			);
			for (const id of ["open", "controls", "share", "pause"])
				expect(await page.locator(`#${id}`).isVisible()).toBe(false);
			await accessible(page, width);

			await press(page, "install");
			await health(page, "Installing");
			await page.getByText("Step 1 of 2 · Download and build").waitFor();
			expect(await page.locator("#install").isVisible()).toBe(false);
			expect(await page.evaluate(() => document.activeElement?.id)).toBe(
				"health",
			);
			await page.reload();
			await health(page, "Installing");
			world.install.step = 1;
			await page.getByText("Step 2 of 2 · Start Assistant").waitFor();
			expect(
				await page.locator("#install-steps [aria-current=step]").textContent(),
			).toContain("In progress");
			await accessible(page, width);

			world.install.state = "failed";
			world.install.next = "Port 4312 is in use. Free it, then try again.";
			await health(page, "Install failed");
			await page.getByText("Port 4312 is in use").waitFor();
			await accessible(page, width);
			await press(page, "install");
			await health(page, "Installing");
			expect(world.install.requests).toBe(2);
			expect(world.install.deployments).toBe(1);

			world.install.state = "installed";
			const link = page.getByRole("link", { name: "Open my Assistant" });
			await link.waitFor();
			expect(await link.getAttribute("href")).toMatch(
				/^https:\/\/assistant\.example\.org\/?$/u,
			);
			await expect
				.poll(() => page.evaluate(() => document.activeElement?.id))
				.toBe("open");
			expect(await page.locator("#installation").isVisible()).toBe(false);
			expect(await page.locator("#controls").isVisible()).toBe(true);
			await page.goto(world.url);
			await link.waitFor();
			expect(world.install.requests).toBe(2);
		} finally {
			await world.close();
		}
	}, 60_000);
});

it("deletes what a failed install left behind", async () => {
	const world = await openInstallationWorld({ actions: ["cleanup"] });
	try {
		const page = await open(390);
		await page.goto(world.url);
		await button(page, "Install Assistant").click();
		await health(page, "Installing");
		expect(await page.locator("#cleanup").isVisible()).toBe(false);
		world.install.state = "failed";
		await health(page, "Install failed");
		await button(page, "Plan deletion").click();
		await page.keyboard.press("Enter");
		await page.getByText("Result · proposed", { exact: true }).waitFor();
		expect(await page.locator("#removal").textContent()).toContain(
			"volume app_data",
		);
		await accessible(page, 390);
		await button(page, "Approve").click();
		await page.getByText("Result · approved", { exact: true }).waitFor();
		await page.locator("#execute").click();
		await page.getByText("Result · recovered", { exact: true }).waitFor();
		expect(world.executed).toEqual(["cleanup"]);
		await button(page, "Refresh status").click();
		await button(page, "Try again to install Assistant").waitFor();
	} finally {
		await world.close();
	}
}, 30_000);

it("sends one install for a double-click", async () => {
	const world = await openInstallationWorld();
	try {
		const page = await open();
		await page.goto(world.url);
		await button(page, "Install Assistant").dblclick();
		await health(page, "Installing");
		expect(world.install.requests).toBe(1);
	} finally {
		await world.close();
	}
});

it("keeps asking while HoBo is away and picks the same install up again", async () => {
	const world = await openInstallationWorld();
	try {
		const page = await open();
		await page.goto(world.url);
		await button(page, "Install Assistant").click();
		await health(page, "Installing");
		await page.route("**/v1/operations/install", (route) => route.abort());
		await page.getByText(/HoBo did not answer/u).waitFor();
		world.install.state = "interrupted";
		await page.unroute("**/v1/operations/install");
		await health(page, "Install stopped");
		await button(page, "Continue installing Assistant").click();
		await health(page, "Installing");
		expect(world.install.deployments).toBe(1);
	} finally {
		await world.close();
	}
}, 30_000);

it("shows the install instead of an earlier change in the address", async () => {
	const world = await openInstallationWorld();
	try {
		world.install.state = "running";
		const page = await open();
		await page.goto(`${world.url}#${"a".repeat(64)}`);
		await page.getByText("Step 1 of 2").waitFor();
		world.install.step = 1;
		await page.getByText("Step 2 of 2").waitFor();
		expect(await page.locator("#installation").isVisible()).toBe(true);
	} finally {
		await world.close();
	}
});

it("works in a browser that blocks storage", async () => {
	const world = await openInstallationWorld();
	try {
		const page = await open();
		await page.addInitScript(() => {
			Object.defineProperty(window, "localStorage", {
				get() {
					throw new DOMException("Blocked", "SecurityError");
				},
			});
		});
		await page.goto(`${world.url}?app=assistant`);
		await health(page, "Not installed");
		await button(page, "Install Assistant").click();
		await health(page, "Installing");
	} finally {
		await world.close();
	}
});

it("keeps the chosen application through an expired session", async () => {
	const code = "c".repeat(43);
	const world = await openInstallationWorld({ code });
	try {
		const page = await open();
		await page.goto(`${world.url}?app=assistant`);
		await page
			.getByText(/sign-in link/u)
			.first()
			.waitFor();
		expect(await page.locator("#installation").isVisible()).toBe(false);
		await page.goto(`${world.url}/sign-in#${code}`);
		await health(page, "Not installed");
		expect(await page.locator("#chosen").isVisible()).toBe(false);
		await page.evaluate(() => {
			for (const key of Object.keys(localStorage))
				localStorage.setItem(key, "expired");
		});
		await button(page, "Install Assistant").click();
		await page.locator("#installation").waitFor({ state: "hidden" });
		expect(world.install.requests).toBe(0);
	} finally {
		await world.close();
	}
});

it("says so when the page manages another application than the chosen one", async () => {
	const world = await openInstallationWorld();
	try {
		const page = await open();
		const notice = page.getByText(
			"You chose nod, but this page manages assistant.",
		);
		await page.goto(`${world.url}?app=nod`);
		await notice.waitFor();
		await page.getByText("Check what the install does").waitFor();
		await page.reload();
		await health(page, "Not installed");
		expect(await notice.isVisible()).toBe(false);
		world.install.state = "installed";
		await page.goto(`${world.url}?app=nod`);
		await notice.waitFor();
		await page.getByRole("link", { name: "Open my Assistant" }).waitFor();
	} finally {
		await world.close();
	}
});

it.each([390, 1440])(
	"keeps restart and the support report out of an install at %i px",
	async (width) => {
		const world = await openInstallationWorld();
		try {
			world.install.state = "installed";
			const page = await open(width);
			const report = page.locator("#report");
			await page.goto(world.url);
			await button(page, "Plan restart").waitFor();
			await button(page, "Preview report").click();
			await report.waitFor();
			world.install.state = "interrupted";
			await button(page, "Diagnose").click();
			await button(page, "Continue installing Assistant").waitFor();
			await health(page, "Install stopped");
			for (const id of ["restart", "support", "planning", "upkeep"])
				expect(await page.locator(`#${id}`).isVisible()).toBe(false);
			await accessible(page, width);
			await button(page, "Continue installing Assistant").click();
			await health(page, "Installing");
			world.install.state = "installed";
			await button(page, "Plan restart").waitFor();
			await report.waitFor();
			await accessible(page, width);
			world.install.state = "running";
			await button(page, "Diagnose").click();
			await health(page, "Installing");
			world.state.user = "viewer";
			await page.getByText("You do not have access to this action.").waitFor();
			expect(await report.textContent()).toBe("");
			expect(await page.locator("#support").isVisible()).toBe(false);
		} finally {
			await world.close();
		}
	},
);
