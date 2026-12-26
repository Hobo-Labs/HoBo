import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
	type CatalogApp,
	loadAppCatalog,
	runFile,
} from "@hobo/example-try-site/app-catalog.ts";
import {
	type AppUnderTest,
	formatAppRun,
	type RunCheck,
	type RunSample,
	recordAppRun,
} from "@hobo/example-try-site/app-run.ts";
import { repoPath } from "@hobo/repo-root";
import { type Browser, chromium, type Page } from "playwright";
import { serve } from "./serve-dist.mts";

const TARGET = "browser";
const STEP_MS = 30_000;
const DOWNLOAD_MS = 150_000;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		dist: { type: "string", default: "dist" },
		rehearse: { type: "boolean", default: false },
	},
});

type BrowserScenario = {
	readonly loads: readonly RegExp[];
	readonly probe: (page: Page) => Promise<string>;
	readonly firstUse: (page: Page) => Promise<string>;
	readonly backup: RunCheck;
	readonly restore: RunCheck;
	readonly reset: (page: Page) => Promise<string>;
};

const storesNothing = {
	notApplicable: "The app keeps nothing after the tab closes.",
} as const;
const noBookingBackup = {
	neverRun: "HoBo has no backup for bookings kept in this browser.",
} as const;

const greeting = (page: Page) => page.frameLocator("[data-app=hello] iframe");
const greeted = (page: Page) =>
	greeting(page).getByText("Hello, Bo!", { exact: true }).first();

const tentIsLit = (lit: boolean) => {
	const [red, green, blue] =
		document
			.querySelector<HTMLCanvasElement>("[data-screen] canvas")
			?.getContext("2d")
			?.getImageData(78, 114, 1, 1).data ?? [];
	return (red === 255 && green === 206 && blue === 86) === lit;
};
const campIsOpen = (page: Page) =>
	page.locator("[data-screen]:not([inert])").waitFor({ timeout: STEP_MS });

const matinee = (page: Page) => page.locator("[data-show=early]");
const seats = (page: Page, count: number) =>
	matinee(page)
		.getByText(`${count} of 8 booked`, { exact: true })
		.waitFor({ timeout: DOWNLOAD_MS });

const browserScenarios = {
	"hello-world": {
		loads: [/\/runtime\/station\.core\.wasm$/u, /\/runtime\/station\.js$/u],
		probe: async (page) => {
			await greeting(page)
				.getByRole("button", { name: "Greet" })
				.waitFor({ timeout: STEP_MS });
			return "The app opened and showed its form.";
		},
		firstUse: async (page) => {
			await greeting(page).getByRole("textbox").fill("Bo");
			await greeting(page).getByRole("button", { name: "Greet" }).click();
			await greeted(page).waitFor({ timeout: STEP_MS });
			return "Typing Bo returned “Hello, Bo!”.";
		},
		backup: storesNothing,
		restore: storesNothing,
		reset: async (page) => {
			await page.reload();
			await greeting(page)
				.getByRole("button", { name: "Greet" })
				.waitFor({ timeout: STEP_MS });
			if (await greeted(page).isVisible())
				throw new Error("The greeting survived a reload.");
			return "A reload cleared the name, and the browser closed.";
		},
	},
	"camp-checklist": {
		loads: [/\/examples\/native\/pack-arm64$/u, /\/browser\/native\.js$/u],
		probe: async (page) => {
			await campIsOpen(page);
			return "The Linux app opened and drew its first screen.";
		},
		firstUse: async (page) => {
			const canvas = page.locator("[data-screen] canvas");
			for (const key of ["1", "2", "3"]) await canvas.press(key);
			await page.waitForFunction(tentIsLit, true, { timeout: STEP_MS });
			return "Packing the tent, water and map lit the tent.";
		},
		backup: storesNothing,
		restore: storesNothing,
		reset: async (page) => {
			await page.reload();
			await campIsOpen(page);
			await page.waitForFunction(tentIsLit, false, { timeout: STEP_MS });
			return "A reload emptied the pack, and the browser closed.";
		},
	},
	"seat-booking": {
		loads: [/\/workerd-linux-arm64-[\d.]+\.tgz$/u, /\/browser\/workerd\.js$/u],
		probe: async (page) => {
			await seats(page, 0);
			return "The booking service started and showed an empty matinee.";
		},
		firstUse: async (page) => {
			await matinee(page).getByRole("button", { name: "Book a seat" }).click();
			await seats(page, 1);
			await page.reload();
			await seats(page, 1);
			return "The matinee kept its booked seat after a reload.";
		},
		backup: noBookingBackup,
		restore: noBookingBackup,
		reset: async (page) => {
			await matinee(page).getByRole("button", { name: "Reset" }).click();
			await seats(page, 0);
			return "Reset freed the seat, and the browser closed.";
		},
	},
} satisfies Readonly<Record<string, BrowserScenario>>;
const scenarios = new Map<string, BrowserScenario>(
	Object.entries(browserScenarios),
);

const git = (...command: string[]) =>
	execFileSync("git", command, { cwd: repoPath("."), encoding: "utf8" }).trim();

function publicRevision(): string {
	const revision = git("rev-parse", "HEAD");
	if (values.rehearse) return revision;
	if (
		git(
			"status",
			"--porcelain",
			"--",
			".",
			`:!${path.dirname(runFile("app", TARGET))}`,
		)
	)
		throw new Error("Commit or remove your changes before recording a run.");
	if (
		!git("branch", "--remotes", "--contains", revision, "--list", "origin/main")
	)
		throw new Error(
			"Record from a commit on main, so readers can open it. Use --rehearse to try a run without saving it.",
		);
	return revision;
}

async function builtVersion(app: string): Promise<string | undefined> {
	const file = path.resolve(values.dist, "examples/index.json");
	const built = JSON.parse(await readFile(file, "utf8")) as {
		readonly apps: readonly Pick<CatalogApp, "id" | "targets">[];
	};
	return built.apps
		.find(({ id }) => id === app)
		?.targets.find(({ id }) => id === TARGET)?.version;
}

function processSampler(browser: Browser): () => Promise<RunSample> {
	const session = browser.newBrowserCDPSession();
	let last: { at: number; cpu: ReadonlyMap<number, number> } | undefined;
	const proportionalMemory = async (id: number) => {
		const rollup = await readFile(`/proc/${id}/smaps_rollup`, "utf8").catch(
			() => "",
		);
		return Number(/^Pss:\s+(\d+) kB$/mu.exec(rollup)?.[1] ?? 0) / 1024;
	};
	const read = async () => {
		const cdp = await session;
		const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
		return {
			at: performance.now(),
			cpu: new Map(processInfo.map(({ id, cpuTime }) => [id, cpuTime])),
		};
	};
	return async () => {
		if (!last) {
			last = await read();
			await pause(250);
		}
		const before = last;
		const now = await read();
		last = now;
		const memory = await Promise.all(
			[...now.cpu.keys()].map(proportionalMemory),
		);
		const memoryMb = memory.reduce((sum, value) => sum + value, 0);
		if (memoryMb === 0) throw new Error("No process memory could be read.");
		const cpuSeconds = [...now.cpu].reduce(
			(sum, [id, seconds]) =>
				sum + Math.max(0, seconds - (before.cpu.get(id) ?? 0)),
			0,
		);
		return {
			memoryMb,
			cpuPercent: (cpuSeconds / ((now.at - before.at) / 1000)) * 100,
		};
	};
}

const digestFromPageCache = (page: Page, url: string) =>
	page.evaluate(async (source) => {
		const cached = await caches.match(source);
		if (!cached) throw new Error("The browser kept no copy of this file.");
		const digest = await crypto.subtle.digest(
			"SHA-256",
			await cached.arrayBuffer(),
		);
		return Array.from(new Uint8Array(digest), (byte) =>
			byte.toString(16).padStart(2, "0"),
		).join("");
	}, url);

function loadedArtifacts(page: Page, loads: readonly RegExp[]) {
	const found = new Map<
		RegExp,
		{ url: string; digest: Promise<string | undefined> }
	>();
	page.context().on("response", (response) => {
		const url = response.url();
		const { pathname } = new URL(url);
		const pattern = loads.find((item) => item.test(pathname));
		if (!pattern || !response.ok() || found.has(pattern)) return;
		const digest = response.body().then(
			(body) => createHash("sha256").update(body).digest("hex"),
			() => undefined,
		);
		found.set(pattern, { url, digest });
	});
	return () =>
		Promise.all(
			loads.map(async (pattern) => {
				const file = found.get(pattern);
				if (!file) throw new Error(`Nothing loaded matches ${pattern}.`);
				const name = path.posix.basename(new URL(file.url).pathname);
				const digest =
					(await file.digest) ?? (await digestFromPageCache(page, file.url));
				return `${name}@sha256:${digest}`;
			}),
		);
}

async function browserApp(
	url: string,
	scenario: BrowserScenario,
): Promise<AppUnderTest> {
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	const proxy = process.env.HTTPS_PROXY;
	const browser = await chromium.launch({
		...(executablePath && { executablePath }),
		...(proxy && { proxy: { server: proxy, bypass: "127.0.0.1" } }),
	});
	const page = await browser.newPage();
	let opened = false;
	page.setDefaultTimeout(STEP_MS);
	return {
		artifacts: loadedArtifacts(page, scenario.loads),
		...(process.platform === "linux" && {
			measured: {
				scope: "All processes of the test browser",
				sample: processSampler(browser),
			},
		}),
		start: async () => {
			const response = await page.goto(url, { timeout: STEP_MS });
			if (!response?.ok()) throw new Error("The page did not load.");
		},
		probe: async () => {
			const result = await scenario.probe(page);
			opened = true;
			return result;
		},
		firstUse: () => scenario.firstUse(page),
		backup: scenario.backup,
		restore: scenario.restore,
		teardown: async () => {
			try {
				return opened
					? await scenario.reset(page)
					: "The app never opened, and the browser closed.";
			} finally {
				await browser.close();
			}
		},
	};
}

async function record(
	app: CatalogApp,
	scenario: BrowserScenario,
	origin: string,
) {
	const version = app.targets.find(({ id }) => id === TARGET)?.version;
	if (!version) throw new Error(`${app.id} lists no source for ${TARGET}.`);
	if ((await builtVersion(app.id)) !== version)
		throw new Error(
			`The built site has another version of ${app.id}. Build it, then record again.`,
		);
	const run = await recordAppRun(
		{ mode: "browser", target: TARGET, revision, version },
		await browserApp(
			`${origin}/HoBo/examples/app/#${app.page.anchor}`,
			scenario,
		),
		{
			now: Date.now,
			pause: (ms) => pause(ms),
			reportFailure: (step, { message }) =>
				console.error(`${app.id}: ${step} failed. ${message}`),
		},
	);
	const text = formatAppRun(run);
	const verdicts = Object.entries(run.steps)
		.map(([step, { verdict }]) => `${step} ${verdict}`)
		.join(", ");
	console.log(`${app.id}: ${verdicts}`);
	const failed = Object.values(run.steps).some(
		({ verdict }) => verdict === "failed",
	);
	const complete = failed || run.artifacts.length > 0;
	if (values.rehearse) console.log(text);
	else if (complete) {
		const file = repoPath(runFile(app.id, TARGET));
		await mkdir(path.dirname(file), { recursive: true });
		await writeFile(file, text);
	} else
		console.error(`${app.id}: not saved, because it names no tested files.`);
	return complete && !failed;
}

const revision = publicRevision();
const { apps } = await loadAppCatalog(repoPath("."));
const server = await serve(path.resolve(values.dist), 0);
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
try {
	for (const id of positionals.length ? positionals : [...scenarios.keys()]) {
		const app = apps.find((item) => item.id === id);
		const scenario = scenarios.get(id);
		if (!app || !scenario)
			throw new Error(
				`No browser test for ${id}. Choose from ${[...scenarios.keys()].join(", ")}.`,
			);
		if (!(await record(app, scenario, origin))) process.exitCode = 1;
	}
} finally {
	server.close();
}
