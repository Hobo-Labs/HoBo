import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { type Browser, chromium } from "playwright";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
	const flag = process.argv[i];
	if (flag) args.set(flag, process.argv[i + 1] ?? "");
}

const DIST = resolve(args.get("--dist") ?? "dist");
const PORT = Number(args.get("--port") ?? 0);
const STRIPPED = process.env.HOBO_PAGES_STRIP_WIT === "1";

interface MimeByExt {
	readonly [ext: string]: string;
}
const TYPES: MimeByExt = {
	".html": "text/html",
	".css": "text/css",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".json": "application/json",
	".wasm": "application/wasm",
	".png": "image/png",
	".svg": "image/svg+xml",
	".woff2": "font/woff2",
	".txt": "text/plain",
	".md": "text/markdown",
};

function serve(dist: string, port: number): Promise<http.Server> {
	const server = http.createServer((req, res) => {
		const url = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
		let path = url.startsWith("/HoBo") ? url.slice("/HoBo".length) : url;
		if (path === "" || path.endsWith("/")) path += "index.html";
		let file = join(dist, path);
		if (!existsSync(file) && existsSync(join(dist, path, "index.html")))
			file = join(dist, path, "index.html");
		if (!existsSync(file)) {
			res.writeHead(404, { "content-type": "text/html" });
			res.end(
				existsSync(join(dist, "404.html"))
					? readFileSync(join(dist, "404.html"))
					: "not found",
			);
			return;
		}
		res.writeHead(200, {
			"content-type": TYPES[extname(file)] ?? "application/octet-stream",
		});
		res.end(readFileSync(file));
	});
	return new Promise((ok) =>
		server.listen(port, "127.0.0.1", () => ok(server)),
	);
}

const failures: string[] = [];
function check(label: string, ok: boolean, detail?: string): void {
	console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures.push(label);
}

async function verifyTrials(browser: Browser) {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
	page.setDefaultTimeout(180_000);
	await page.addInitScript(() => {
		Object.defineProperty(window, "localStorage", {
			get() {
				throw new DOMException("Storage is blocked", "SecurityError");
			},
		});
	});
	const unexpected: string[] = [];
	page.on("pageerror", (error) => unexpected.push(error.message));
	await page.route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.protocol === "blob:") return route.continue();
		if (
			url.origin !== origin ||
			request.method() !== "GET" ||
			!url.pathname.startsWith("/HoBo/") ||
			!existsSync(join(DIST, url.pathname.slice("/HoBo/".length)))
		) {
			unexpected.push(url.pathname);
			return route.abort();
		}
		return route.continue();
	});
	await page.goto(`${origin}/HoBo/examples/`);
	await page.locator('[data-trial="hello-world"] button:enabled').waitFor();
	const greeting = page.locator('[data-trial="hello-world"]');
	await greeting
		.getByRole("button", { name: "Try Hello World" })
		.press("Enter");
	const hello = greeting.frameLocator("iframe");
	await hello.getByText("Hello World!", { exact: true }).waitFor();
	await page.keyboard.press("Tab");
	check(
		"trial: tab moves from launch into the greeting",
		await hello
			.getByRole("textbox")
			.evaluate((field) => field.matches(":focus")),
	);
	await page.keyboard.type("Bo");
	await page.keyboard.press("Enter");
	await hello.getByText("Hello, Bo!", { exact: true }).waitFor();

	const list = page.locator('[data-trial="todo-api"]');
	const launch = list.getByRole("button");
	await page.route("**/*.wasm", (route) => route.fulfill({ status: 404 }), {
		times: 1,
	});
	await launch.press("Enter");
	await list.getByRole("button", { name: "Try again" }).waitFor();
	check(
		"trial: missing WebAssembly keeps focus on retry",
		await launch.evaluate((button) => button.matches(":focus")),
	);
	await page.keyboard.press("Enter");
	const tasks = list.frameLocator("iframe");
	await tasks.getByText("Your list is empty.").waitFor();
	await page.keyboard.press("Tab");
	const taskName = `Pack the tent ${"x".repeat(80)}`;
	await page.keyboard.insertText(taskName);
	await page.keyboard.press("Enter");
	const task = tasks.getByRole("checkbox", { name: taskName });
	await task.waitFor();
	await task.press("Space");
	check("trial: keyboard adds and completes a task", await task.isChecked());
	for (const width of [390, 1440]) {
		await page.setViewportSize({ width, height: 844 });
		const fits = await Promise.all(
			page
				.frames()
				.map((frame) =>
					frame.evaluate(
						() => document.documentElement.scrollWidth <= innerWidth,
					),
				),
		);
		check(`trial: page and both apps fit at ${width}px`, fits.every(Boolean));
	}
	await list.getByRole("button", { name: "Reset list" }).press("Enter");
	await list.getByText("Reset complete.").waitFor();
	check(
		"trial: reset keeps focus, clears tasks and keeps the greeting",
		(await launch.evaluate((button) => button.matches(":focus"))) &&
			(await task.count()) === 0 &&
			(await hello.getByText("Hello, Bo!", { exact: true }).isVisible()),
	);
	check(
		"trial: no unexpected requests or page errors",
		unexpected.length === 0,
		unexpected.join(", "),
	);
	await page.close();
}

if (!existsSync(DIST)) {
	console.error(`dist not found at ${DIST} — run the site build first`);
	process.exit(1);
}

const server = await serve(DIST, PORT);
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const catalogRes = await fetch(`${origin}/HoBo/examples/index.json`);
check("catalog: /HoBo/examples/index.json responds", catalogRes.ok);
const catalog = (await catalogRes.json()) as readonly {
	id: string;
	source: string;
	deployKind: string;
}[];
for (const id of ["hello-world", "todo-api"]) {
	const entries = catalog.filter((entry) => entry.id === id);
	check(
		`catalog: ${id} ships once as a browser app`,
		entries.length === 1 && entries[0]?.deployKind === "browser-wit",
	);
}
check(
	"catalog: hello-world ships real Bindle source",
	catalog.some(
		(entry) =>
			entry.id === "hello-world" && entry.source.includes("@hobo/bindles"),
	),
);

const manifestRes = await fetch(
	`${origin}/HoBo/examples/runtime/manifest.json`,
);
if (STRIPPED) {
	console.log(
		"· runtime: HOBO_PAGES_STRIP_WIT=1 — skipping runtime + browser flow",
	);
} else {
	check("runtime: manifest.json ships", manifestRes.ok);
	if (manifestRes.ok) {
		const manifest = (await manifestRes.json()) as {
			assets: readonly string[];
			assetDigests: Record<string, string>;
		};
		const priorFailures = failures.length;
		for (const asset of manifest.assets) {
			const res = await fetch(`${origin}/HoBo/examples/runtime/${asset}`, {
				method: "HEAD",
			});
			if (!res.ok)
				check(`runtime: asset ${asset} ships`, false, `HTTP ${res.status}`);
		}
		check(
			"runtime: all manifest assets ship",
			manifest.assets.length > 0 && failures.length === priorFailures,
		);
	}

	let browser: Browser | null = null;
	try {
		const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
		browser = await chromium.launch(executablePath ? { executablePath } : {});
		const page = await browser.newPage();
		page.setDefaultTimeout(180_000);
		const pageErrors: string[] = [];
		const unexpectedRequests: string[] = [];
		await page.route("**/*", async (route) => {
			const request = route.request();
			const url = new URL(request.url());
			if (
				url.pathname.includes("/api/") ||
				(url.origin !== origin &&
					["fetch", "xhr"].includes(request.resourceType()))
			) {
				unexpectedRequests.push(url.pathname);
				await route.abort();
				return;
			}
			await route.continue();
		});
		page.on("response", (response) => {
			if (response.status() === 404)
				unexpectedRequests.push(new URL(response.url()).pathname);
		});
		page.on("pageerror", (error) => pageErrors.push(error.message));
		await page.goto(`${origin}/HoBo/examples/`, { waitUntil: "networkidle" });

		await page.locator("[data-advanced-console]").click();
		const deployStations = page.locator("[data-deploy-stations]");
		await deployStations.waitFor({ state: "visible" });
		await page.waitForFunction(
			() =>
				!document.querySelector<HTMLButtonElement>("[data-deploy-stations]")
					?.disabled,
		);
		const selected = page.locator("[data-yard-select] option:checked");
		check(
			"pool: Local only starts with Browser WASM alone",
			(await selected.count()) === 1 &&
				(await selected.first().getAttribute("value")) === "browser-wasm",
		);
		await deployStations.click();
		await page.waitForFunction(() => {
			const state = document.querySelector("[data-deploy-state]")?.textContent;
			return state === "stations-ready" || state === "failed";
		});
		const poolState = await page.locator("[data-deploy-state]").textContent();
		const terminal =
			(await page.locator("[data-terminal]").textContent()) ?? "";
		check(
			"pool: stations provision on a static host",
			poolState === "stations-ready",
			terminal.split("\n").slice(-3).join(" · "),
		);
		check(
			"pool: browser-wasm station hosts in-page",
			terminal.includes("in-page browser Environment Station") ||
				terminal.includes("local station ready"),
		);

		const appChoice = page.locator("[data-app-select]");
		const terms = page.locator("[data-terms-fold]");
		for (const app of ["todo-api", "hello-world"]) {
			await appChoice.selectOption(app);
			const disclosure = (await terms.textContent()) ?? "";
			check(
				`ship: ${app} discloses local browser terms`,
				(await terms.isVisible()) &&
					(await page.locator("[data-pool-claim-url]").isHidden()) &&
					(await page.locator("[data-pool-claim-note]").isHidden()) &&
					(await page.locator("[data-claim-codes]").isHidden()) &&
					disclosure.includes("Browser WASM") &&
					disclosure.includes("0 claim actions") &&
					disclosure.includes("no sponsor") &&
					disclosure.includes("Current preview") &&
					!/Prisma|Vercel|deadline|48h/iu.test(disclosure),
			);
		}

		const deployApps = page.locator("[data-deploy-apps]");
		await page.waitForFunction(
			() =>
				!document.querySelector<HTMLButtonElement>("[data-deploy-apps]")
					?.disabled,
		);
		const deployApp = async () => {
			await deployApps.click();
			await page.waitForFunction(() => {
				const state = document.querySelector(
					"[data-deploy-state]",
				)?.textContent;
				return state === "live" || state === "failed";
			});
		};
		const hosts = page.locator("[data-host-frame]");
		await page.route("**/*.wasm", (route) => route.fulfill({ status: 503 }), {
			times: 1,
		});
		await deployApp();
		check(
			"ship: a failed runtime download leaves no host frame",
			(await page.locator("[data-deploy-state]").textContent()) === "failed" &&
				(await page.locator("[data-terminal]").textContent())?.includes(
					"503",
				) === true &&
				(await hosts.count()) === 0,
		);
		await deployApp();
		const shipState = await page.locator("[data-deploy-state]").textContent();
		const shipTerminal =
			(await page.locator("[data-terminal]").textContent()) ?? "";
		check(
			"ship: retry starts one live hello-world WIT component on the static artifact",
			shipState === "live" && (await hosts.count()) === 1,
			shipTerminal.split("\n").slice(-3).join(" · "),
		);
		check(
			"pool and ship: no provider requests, bridge probes or 404s",
			unexpectedRequests.length === 0,
			unexpectedRequests.join(", "),
		);
		check(
			"page: no uncaught errors",
			pageErrors.length === 0,
			pageErrors.slice(0, 3).join(" · "),
		);
		await verifyTrials(browser);
	} finally {
		await browser?.close();
	}
}

server.close();
if (failures.length > 0) {
	console.error(
		`\n${failures.length} check(s) failed — do not publish this dist.`,
	);
	process.exit(1);
}
console.log("\ndist verified: the Examples console works as deployed.");
