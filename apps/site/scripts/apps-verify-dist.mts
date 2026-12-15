import assert from "node:assert/strict";
import { preview } from "astro";
import { chromium, type Page } from "playwright";
import { verifyButtons } from "./buttons-verify-dist.mts";

async function verifyNod(page: Page, directory: string) {
	await page.getByRole("link", { name: "Set up Nod locally" }).press("Enter");
	await page.waitForURL(`${directory}nod/`);
	await page.getByRole("heading", { name: "Your day with Nod" }).waitFor();
	assert(await page.getByText(/Managed hosting is unavailable/).isVisible());
	assert(await page.getByText(/HoBo turns usage sharing off/).isVisible());
	assert.equal(await page.locator("form, input, select, iframe").count(), 0);
	const resume = page.getByText("How do I get back to my Nod?");
	await resume.press("Enter");
	assert(await page.getByText(/pnpm hobo yard nod status/).isVisible());
	await resume.press("Enter");
	assert(await resume.evaluate((node) => document.activeElement === node));
	await page.getByText("Sharing and permissions").press("Enter");
	assert(await page.getByText(/conversation traces start off/).isVisible());
	assert(await page.getByText(/n8n and Composio/).isVisible());
	await page.getByText("Storage, backups and stopping").press("Enter");
	assert(await page.getByText(/pnpm hobo yard nod stop/).isVisible());
	await page.getByText("Prepare the computer").press("Enter");
	const entry = page.getByRole("link", { name: /Nod version/ });
	const pin = (await entry.getAttribute("href"))?.split("/").at(-1);
	assert(
		pin && (await page.getByText(/git clone/).textContent())?.endsWith(pin),
	);
	const local = page.getByText(/On this computer · recommended/);
	await local.press("Enter");
	const model = page.getByText(/pnpm hobo yard nod start .*--model auto/);
	assert(await model.isVisible());
	await page.getByText("I have a model account").press("Enter");
	assert(await page.getByText(/Settings → Models/).isVisible());
	assert(await model.isHidden());
	await page.getByText("I’m not sure yet").press("Enter");
	assert(
		await page.getByText(/price, quota, region or data policy/).isVisible(),
	);
	assert(await page.getByText(/Settings → Models/).isHidden());
	assert(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
	);
	await local.press("Enter");
	assert(await model.isVisible());
	await page.goto(
		`${directory}nod/?address=https://unverified.example&ready=true`,
	);
	assert.equal(
		await page
			.getByRole("link", { name: /Open my Nod|Review hosting/ })
			.count(),
		0,
	);
	assert.equal(await page.locator('a[href*="unverified.example"]').count(), 0);
	await page
		.getByRole("link", { name: /account-free browser example/ })
		.press("Enter");
	await page.waitForURL(`${directory}?trial=yes`);
	await page.getByRole("form").waitFor();
	assert.equal(
		await page.getByRole("link", { name: "Nod", exact: true }).count(),
		0,
	);
}

async function verify(page: Page, origin: string) {
	page.setDefaultTimeout(90000);
	const unexpected: string[] = [];
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.route("**/*", (route) => {
		const url = new URL(route.request().url());
		if (url.origin === origin && route.request().method() === "GET")
			return route.continue();
		unexpected.push(url.origin);
		return route.abort();
	});
	await page.addInitScript(() => {
		window.addEventListener("message", (event) => {
			if (event.data?.source === "hobo-tasks")
				throw new Error("A temporary task left the trial frame");
		});
	});
	const base = `${origin}/HoBo/apps/`;
	await page.clock.setFixedTime(new Date("2026-12-14T12:00:00Z"));
	for (const width of [390, 1440]) {
		await page.setViewportSize({ width, height: 930 });
		await page.goto(`${origin}/HoBo/examples/`);
		const feature = page.getByRole("link", { name: "Set up Nod locally" });
		assert.equal(await feature.getAttribute("href"), "/HoBo/apps/nod/");
		assert(
			await page.getByRole("button", { name: "Try the list" }).isVisible(),
		);
		assert(
			await page.getByRole("button", { name: "Try Hello World" }).isVisible(),
		);
		assert.equal(await page.locator("[data-trial] iframe[src]").count(), 0);
		await verifyNod(page, base);
		await page.goto(base);
		assert.equal(
			await page.locator("article[data-app]").first().getAttribute("data-app"),
			"nod",
		);
		const form = page.getByRole("form");
		await form.waitFor();
		const count = await page.evaluate(async () => {
			const response = await fetch("/HoBo/apps/index.json");
			return (await response.json()).apps.length;
		});
		assert.equal(await page.locator("article[data-app]").count(), count);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		);
		const search = page.getByRole("searchbox");
		await search.fill("no matches in this set");
		await search.press("Enter");
		await page.getByRole("button", { name: "Show all apps" }).press("Enter");
		await page.getByRole("checkbox").press("Space");
		await page.waitForURL("**/?trial=yes");
		assert.equal(
			await page.getByRole("link", { name: "Nod", exact: true }).count(),
			0,
		);
		await page.goBack();
		await page.getByRole("link", { name: "Nod", exact: true }).waitFor();
		await page.goForward();
		assert(await page.getByRole("checkbox").isChecked());
		await page
			.getByRole("link", { name: "To-do list", exact: true })
			.press("Enter");
		const start = page.getByRole("button", { name: "Start To-do list" });
		await page.locator("button[aria-controls=trial]:enabled").waitFor();
		await start.press("Enter");
		const list = page.frameLocator("iframe");
		const box = list.getByRole("textbox");
		await box.fill("Pack the tent");
		await box.press("Enter");
		const task = list.getByRole("checkbox", { name: "Pack the tent" });
		await task.press("Space");
		assert(await task.isChecked());
		await page.getByRole("button", { name: "Reset and close" }).press("Enter");
		await start.press("Enter");
		await box.waitFor();
		assert.equal(await list.getByRole("checkbox").count(), 0);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		);
		console.log(
			width,
			"px · Nod setup, privacy, recovery, directory, filters, trial and reset passed",
		);
	}
	await verifyButtons(page, origin);
	await page.goto(`${base}hello-world/`);
	await page.locator("button[aria-controls=trial]:enabled").waitFor();
	const greeting = page.getByRole("button", {
		name: "Start Personal greeting",
	});
	await greeting.press("Enter");
	const trial = page.frameLocator("iframe");
	const name = trial.getByRole("textbox");
	await name.fill("Mina");
	await name.press("Enter");
	await trial.getByRole("status").filter({ hasText: "Mina" }).waitFor();
	await page.getByRole("button", { name: "Reset and close" }).press("Enter");
	await greeting.press("Enter");
	await name.waitFor();
	assert.equal(await name.inputValue(), "");
	assert.equal(await trial.getByText(/Mina/).count(), 0);
	await page.getByRole("button", { name: "Reset and close" }).press("Enter");
	await page.route(
		"**/examples/runtime/manifest.json",
		async (route) => {
			const response = await route.fetch();
			const manifest = await response.json();
			await route.fulfill({
				response,
				json: { ...manifest, sourceDigest: `sha256:${"0".repeat(64)}` },
			});
		},
		{ times: 1 },
	);
	await greeting.press("Enter");
	await page.getByText(/Couldn’t verify/).waitFor();
	assert(await page.locator("iframe").isHidden());
	console.log(
		"Greeting and reset passed. Source drift refused. Temporary tasks stayed in the frame.",
	);
	await page.route("**/examples/index.json", (route) =>
		route.fulfill({ json: [] }),
	);
	await page.goto(`${base}hello-world/`);
	await page.locator("button[aria-controls=trial]:enabled").waitFor();
	await page
		.getByRole("button", { name: "Start Personal greeting" })
		.press("Enter");
	await page.getByText(/Couldn’t verify/).waitFor();
	assert(await page.locator("iframe").isHidden());
	await page.clock.setFixedTime(new Date("2100-01-01T00:00:00Z"));
	await page.reload();
	await page.getByText(/needs a new check/).waitFor();
	assert(
		await page
			.getByRole("button", { name: "Start Personal greeting" })
			.isDisabled(),
	);
	for (const width of [390, 1440]) {
		await page.setViewportSize({ width, height: 930 });
		await page.goto(`${origin}/HoBo/guide/setup-evidence/`);
		await page.getByRole("heading", { name: "What setup takes" }).waitFor();
		assert(await page.locator("[data-claims]").isHidden());
		assert(await page.locator("[data-withheld]").isVisible());
		await page.getByText("Check the source and repeat the test").press("Enter");
		await page.getByText(/different app revision/).waitFor();
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		);
		console.log(width, "px · setup evidence and expired claim check passed");
	}
	assert.deepEqual(errors, []);
	assert.deepEqual(unexpected, []);
	console.log(
		"Stale or changed versions stayed closed. No external requests or writes.",
	);
}
const server = await preview({
	server: { host: "127.0.0.1", port: 0 },
	logLevel: "error",
});
try {
	const browser = await chromium.launch({
		executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH,
	});
	try {
		await verify(await browser.newPage(), `http://127.0.0.1:${server.port}`);
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
