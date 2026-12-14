import assert from "node:assert/strict";
import { preview } from "astro";
import { chromium, type Page } from "playwright";

const canary = "private-sample-text";
const valid = JSON.stringify({
	services: {
		records: {
			image: "postgres:16",
			environment: [`EXAMPLE_NOTE=${canary}`],
		},
	},
});

async function select(page: Page, buffer: Buffer) {
	const picker = page.waitForEvent("filechooser");
	await page.getByRole("button", { name: "Choose a JSON file" }).press("Enter");
	await (await picker).setFiles({
		name: `${canary}.json`,
		mimeType: "application/json",
		buffer,
	});
	assert.equal(await page.locator('input[type="file"]').inputValue(), "");
}

async function verify(page: Page, origin: string) {
	const unexpected: string[] = [];
	page.on("pageerror", () => unexpected.push("uncaught error"));
	page.on("console", (entry) => {
		if (entry.text().includes(canary)) unexpected.push("sensitive log");
	});
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("DOMStorage.enable");
	const changed = () => unexpected.push("storage write");
	cdp.on("DOMStorage.domStorageItemAdded", changed);
	cdp.on("DOMStorage.domStorageItemUpdated", changed);
	cdp.on("DOMStorage.domStorageItemRemoved", changed);
	cdp.on("DOMStorage.domStorageItemsCleared", changed);
	await page.goto(`${origin}/HoBo/move/`, { waitUntil: "networkidle" });
	const guide = page.getByRole("link", { name: "Read the migration guide" });
	const path = "/HoBo/cicd/migration/";
	assert.equal(await guide.getAttribute("href"), path);
	const paths = await page
		.locator("a[href]")
		.evaluateAll((anchors) =>
			anchors.flatMap((anchor) =>
				anchor instanceof HTMLAnchorElement && anchor.origin === location.origin
					? [anchor.pathname]
					: [],
			),
		);
	for (const link of new Set(paths)) {
		assert.ok(link.startsWith("/HoBo/"));
		assert.ok((await page.request.head(origin + link)).ok(), link);
	}
	const response = await page.request.get(`${origin}${path}`);
	assert.equal(response.status(), 200);
	assert.match(await response.text(), /href="\/HoBo\/move\/"/);
	await page.route("**/*", (route) => {
		unexpected.push("network request");
		return route.abort();
	});

	const sample = page.getByRole("button", { name: "Review a photo library" });
	const reset = page.getByRole("button", { name: "Clear review" });
	const report = page.getByRole("region", { name: "Move review" });
	const error = page.getByRole("alert");
	for (const width of [390, 1440]) {
		await page.setViewportSize({ width, height: 844 });
		await sample.press("Enter");
		const example = (await report.textContent()) ?? "";
		assert.match(example, /3 services and 2 volume mounts/);
		assert.match(example, /Export this database/);
		assert.match(example, /Depends on albums/);
		assert.ok(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		);
		await page.keyboard.press("Tab");
		assert.ok(await reset.evaluate((node) => node.matches(":focus")));
		await page.keyboard.press("Enter");
		assert.ok(await sample.evaluate((node) => node.matches(":focus")));
		assert.equal(await report.getByRole("heading", { level: 3 }).count(), 0);
		await page.keyboard.press("Tab");
		await page.keyboard.press("Space");
		const blocked = (await report.textContent()) ?? "";
		assert.match(blocked, /Resolve the warnings/);
		assert.match(blocked, /bind mount/);
		console.log(`ok  ${width}px keyboard samples, storage, warnings and reset`);
	}

	for (const invalid of [
		Buffer.from(`{${canary}`),
		Buffer.alloc(256 * 1024 + 1),
	]) {
		await select(page, Buffer.from(valid));
		await report.getByRole("heading", { name: /records/ }).waitFor();
		assert.ok(!(await page.content()).includes(canary));
		await select(page, invalid);
		await error.waitFor();
		assert.ok(!(await page.content()).includes(canary));
		assert.ok(!(await report.textContent())?.includes("records"));
		await reset.press("Enter");
		assert.equal(await error.textContent(), "");
	}
	await page.evaluate((marker) => {
		File.prototype.text = async () => {
			throw new Error(marker);
		};
	}, canary);
	await select(page, Buffer.from(valid));
	await error.waitFor();
	assert.ok(!(await page.content()).includes(canary));
	await page.evaluate((input) => {
		File.prototype.text = () =>
			new Promise((resolve) => {
				window.addEventListener("finish-read", () => resolve(input), {
					once: true,
				});
			});
	}, valid);
	await select(page, Buffer.from(valid));
	await reset.press("Enter");
	await page.evaluate(() => window.dispatchEvent(new Event("finish-read")));
	assert.equal(await report.getByRole("heading", { level: 3 }).count(), 0);
	assert.deepEqual(unexpected, []);
	assert.deepEqual(await page.context().storageState({ indexedDB: true }), {
		cookies: [],
		origins: [],
	});
	console.log(
		"ok  private file, malformed and oversized input, late read after reset, no uploads or storage writes",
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
