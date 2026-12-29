import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import type { InferenceRoute, ModelReport } from "@hobo/ai/models";
import { constantTimeEqual } from "@hobo/core/constant-time";
import {
	isLiveRunCurrent,
	LIVE_RUN_WINDOW_MS,
} from "@hobo/core/execution-evidence";
import nod from "@hobo/example-nod/src/bindle.ts";
import type { ModelDeclared } from "@hobo/example-nod/src/first-use.ts";
import type {
	CatalogApp,
	CommunityApp,
} from "@hobo/example-try-site/app-catalog.ts";
import {
	type Browser,
	type BrowserContextOptions,
	chromium,
	type Locator,
	type Page,
} from "playwright";
import {
	dataPath,
	nodRevision,
	sharingDefaults,
} from "../src/lib/examples/browser/nod/data-path.ts";
import {
	nodRelease,
	releaseView,
} from "../src/lib/examples/live/nod-release.ts";
import { serve } from "./serve-dist.mts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
	const flag = process.argv[i];
	if (flag) args.set(flag, process.argv[i + 1] ?? "");
}

const DIST = resolve(args.get("--dist") ?? "dist");
const PORT = Number(args.get("--port") ?? 0);
const shots = args.get("--screenshots");
const STRIPPED = process.env.HOBO_PAGES_STRIP_WIT === "1";

const failures: string[] = [];
function check(label: string, ok: boolean, detail?: string): void {
	console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures.push(label);
}

const NETLIFY = "https://api.netlify.com/api/v1";

async function openPage(browser: Browser, options: BrowserContextOptions = {}) {
	const context = await browser.newContext(options);
	await context.route(
		(url) => url.origin !== origin && /^https?:$/u.test(url.protocol),
		async (route) => {
			const request = route.request();
			const { href, pathname } = new URL(request.url());
			if (!href.startsWith(NETLIFY)) return route.abort();
			if (pathname.endsWith("/drop/token"))
				return route.fulfill({ json: { token: "example" } });
			if (pathname.endsWith("/drop"))
				return route.fulfill({
					json: {
						id: "site",
						subdomain: "hobo-example",
						deploy_id: "deploy",
						required: Object.values(request.postDataJSON().files),
					},
				});
			if (request.method() === "PUT") return route.fulfill({ json: {} });
			return route.fulfill({
				json: {
					id: "deploy",
					site_id: "site",
					state: "ready",
					ssl_url: "https://hobo-example.netlify.app",
				},
			});
		},
	);
	return context.newPage();
}
const settled = (page: Page) =>
	page
		.locator("[data-guide]:is([data-state=done], [data-state=error])")
		.waitFor({ timeout: 60_000 });

const shows = (page: Page, view: "app" | "routing") =>
	page.locator(`[data-guide][data-view=${view}]`).waitFor({ timeout: 60_000 });
async function backToRouting(page: Page) {
	await page.locator("[data-view-routing]").click();
	await shows(page, "routing");
}

async function clickOnceDrawn(target: Locator, timeout = 30_000) {
	const deadline = performance.now() + timeout;
	do {
		await target.hover({ timeout });
		if (await target.evaluate((el) => el.matches(":hover")))
			return target.click({ timeout });
	} while (performance.now() < deadline);
	throw new Error(`The pointer never reached ${target} within ${timeout} ms`);
}

async function verifyIntro(browser: Browser, width: number) {
	const page = await openPage(browser, { viewport: { width, height: 844 } });
	await page.goto(`${origin}/HoBo/examples/`);
	await page.locator(".guide-layout[aria-busy=false]").waitFor();
	const intro = page.locator(".guide-intro");
	check(
		`intro: the guide opens the page with no extra copy, links or frames at ${width}px`,
		(await page
			.locator("main")
			.evaluate((main) =>
				main.firstElementChild?.hasAttribute("data-guide"),
			)) === true &&
			(await intro.locator("p").count()) === 1 &&
			(await intro.locator("a, iframe").count()) === 0,
	);
	await page.close();
}

const defaultRoutes: InferenceRoute[] = [
	{ tag: "kilo", model: "kilo-auto/free" },
	{ tag: "openrouter", model: "nvidia/nemotron-3-ultra-550b-a55b:free" },
	{ tag: "browser" },
];

interface NodTestWindow extends Window {
	nodRoutes?: InferenceRoute[];
	reportNodAnswer?(report: ModelReport): void;
	nodStarts?: number;
	nodTerminations?: number;
	finishNodStart?(): void;
	finishNodStop?(error?: string): void;
}

async function verifyNodPreview(browser: Browser) {
	const page = await openPage(browser, {
		viewport: { width: 1280, height: 844 },
	});
	page.setDefaultTimeout(20_000);
	await page.addInitScript({
		content: `
			const NativeWorker = window.Worker;
			Object.defineProperty(navigator, "serviceWorker", { value: {
				async register() { return { async update() {}, active: { state: "activated", postMessage() {} } }; },
				addEventListener() {}, removeEventListener() {}
			} });
			window.Worker = class {
				constructor(url, options) {
					if (!String(url).includes("nod-kernel.js")) return new NativeWorker(url, options);
				}
				postMessage(message) {
					if (message.type === "routes") window.nodRoutes = message.routes;
					if (message.type === "start") {
						window.nodStarts = (window.nodStarts ?? 0) + 1;
						window.reportNodAnswer = (report) => this.onmessage({ data: { type: "report", report } });
						window.finishNodStart = () => this.onmessage({ data: { type: "ready" } });
					}
					if (message.type === "stop") window.finishNodStop = (error) => this.onmessage({ data: { type: "stopped", error } });
				}
				terminate() { window.nodTerminations = (window.nodTerminations ?? 0) + 1; }
			};
		`,
	});
	await page.goto(`${origin}/HoBo/examples/#nod`);
	await page.locator(".guide-layout[aria-busy=false]").waitFor();
	const story = page.locator("[data-story=nod]");
	const run = page.locator("[data-run]");
	const panel = page.locator("[data-app=nod]");
	const status = panel.locator("[role=status]");
	const starts = (count: number) =>
		page.waitForFunction((expected) => {
			const controls: NodTestWindow = window;
			return controls.nodStarts === expected;
		}, count);
	const finishStart = () =>
		page.evaluate(() => {
			const controls: NodTestWindow = window;
			controls.finishNodStart?.();
		});
	const finishStop = (error?: string) =>
		page.evaluate((message) => {
			const controls: NodTestWindow = window;
			controls.finishNodStop?.(message);
		}, error);
	const close = page.locator("[data-close-app]");
	const fullScreen = page.locator("[data-full-screen]");
	await run.click();
	await starts(1);
	await settled(page);
	check(
		"nod: one click routes to every ready target and says Nod is starting",
		(await page.locator("[data-step]").textContent()) ===
			"Starting in this browser…" &&
			(await story
				.locator("[data-target=netlify] [data-verdict]")
				.textContent()) === "Live" &&
			(await story.isVisible()) &&
			(await panel.isHidden()) &&
			(await fullScreen.isHidden()),
	);
	await close.click();
	check(
		"nod: closing during startup stops the Linux guest at once",
		(await panel.isHidden()) &&
			(await page.evaluate(() => {
				const controls: NodTestWindow = window;
				return controls.nodTerminations === 1;
			})),
	);
	await run.click();
	await starts(2);
	for (const included of [false, true]) {
		await story.locator("[data-inference=kilo]").click();
		await page.locator("[name=route-here]").setChecked(included);
		await page.locator("[data-policy] [data-done]").click();
	}
	check(
		"nod: changing a target while Nod starts keeps the progress in view",
		(await page.locator("[data-step]").textContent()) ===
			"Starting in this browser…",
	);
	await story.locator("[data-target=vercel]").click();
	const destination = page.locator("[data-destination]");
	await destination.locator("[name=sandbox-key]").fill("example");
	await destination.locator("[data-save]").click();
	check(
		"nod: adding a cloud while Nod starts says that it publishes a copy",
		(await page.locator("[data-message]").textContent())?.startsWith(
			"Live on Netlify. Publishes a public copy on Vercel.",
		) === true,
	);
	await story.locator("[data-target=vercel]").click();
	await destination.locator("[name=include-provider]").uncheck();
	await destination.locator("[data-save]").click();
	await finishStart();
	await panel.locator("iframe[title=Nod]").waitFor();
	await page
		.locator("[data-live-on]", { hasText: "Running on This browser + Netlify" })
		.waitFor();
	const text = (await panel.textContent()) ?? "";
	check(
		"nod: opens ready to use, with no owner key and a full-screen link",
		!/key|sign in/iu.test(text) &&
			(await fullScreen.getAttribute("href"))?.endsWith(
				"/examples/app/#nod",
			) === true &&
			(await fullScreen.getAttribute("target")) === "_blank",
	);
	for (const [width, height] of [
		[360, 740],
		[390, 844],
		[768, 1024],
		[1280, 844],
	] as const) {
		await page.setViewportSize({ width, height });
		check(
			`nod: the frame stays inside the card at ${width}px`,
			await page.evaluate(() => {
				const frame = document
					.querySelector(".nod-frame")
					?.getBoundingClientRect();
				const card = document
					.querySelector(".guide-stage")
					?.getBoundingClientRect();
				return (
					frame !== undefined &&
					card !== undefined &&
					frame.left > card.left &&
					frame.right < card.right &&
					frame.bottom < card.bottom &&
					document.documentElement.scrollWidth <= window.innerWidth
				);
			}),
		);
	}
	await page.locator("[data-view-routing]").click();
	const target = (tag: string) => story.locator(`[data-inference=${tag}]`);
	const verdict = (tag: string) =>
		target(tag).locator("[data-verdict]").textContent();
	const save = page.locator("[data-policy] [data-done]");
	const routes = () =>
		page.evaluate(() => {
			const controls: NodTestWindow = window;
			return JSON.stringify(controls.nodRoutes);
		});
	check(
		"nod: routes to free models with nothing set up",
		(await routes()) === JSON.stringify(defaultRoutes) &&
			(await verdict("kilo")) === "Ready" &&
			(await verdict("browser")) === "Ready" &&
			(await verdict("openrouter")) === "Ready" &&
			(await story.locator("[data-inference][data-quoted]").count()) === 3 &&
			(await verdict("vercel")) === "Add key",
	);
	check(
		"nod: every deployment target joins at HoBo AI",
		(await story.locator("[data-join] path").count()) ===
			(await story.locator("[data-target]").count()),
	);
	await page.evaluate(() => {
		const controls: NodTestWindow = window;
		controls.reportNodAnswer?.({
			answered: "browser",
			answers: { browser: 1, openrouter: 2 },
			busy: ["kilo"],
		});
	});
	check(
		"nod: the map shows how chats spread across the models",
		(await verdict("browser")) === "1 chat" &&
			(await verdict("openrouter")) === "2 chats" &&
			(await verdict("kilo")) === "Busy" &&
			(await story.locator("[data-inference-path][data-traced]").count()) ===
				1 &&
			(await story.locator("[data-inference]").evaluateAll((targets) =>
				targets.every((target) => {
					const name = target.querySelector("div")?.getBoundingClientRect();
					const verdict = target
						.querySelector("[data-verdict]")
						?.getBoundingClientRect();
					return !!name && !!verdict && name.right <= verdict.left;
				}),
			)),
	);
	await verifySignIn(page, target("openrouter"));
	check(
		"nod: signing in sends OpenRouter chats with the visitor's own key",
		(await routes()) ===
			JSON.stringify([
				defaultRoutes[0],
				{
					tag: "openrouter",
					model: "nvidia/nemotron-3-ultra-550b-a55b:free",
					key: "sk-or-example",
					free: true,
				},
				defaultRoutes[2],
			]),
	);
	await target("openrouter").click();
	await page.locator("#provider-secret").fill("");
	await save.click();
	await verifyPanes(page, story);
	const list = "https://api.kilo.ai/api/gateway/models";
	const free = "example/other-free";
	await page.route(list, (route) =>
		route.fulfill({
			json: {
				data: ["kilo-auto/free", free].map((id) => ({
					id,
					name: id,
					isFree: true,
					architecture: {
						input_modalities: ["text"],
						output_modalities: ["text"],
					},
					supported_parameters: ["max_tokens", "tools"],
					pricing: { prompt: "0", completion: "0" },
				})),
			},
			headers: { "access-control-allow-origin": "*" },
		}),
	);
	const choose = async (id: string) => {
		await target("kilo").click();
		await page.locator(`[name=gateway-model][value="${id}"]`).check();
		await save.click();
	};
	await choose(free);
	check(
		"nod: any of Kilo's free models works without a key",
		(await routes()).startsWith(
			JSON.stringify([{ tag: "kilo", model: free, free: true }]).slice(0, -1),
		),
	);
	await choose("kilo-auto/free");
	await page.unroute(list);
	await target("anthropic").click();
	await save.click();
	check(
		"nod: a provider needs a key, and only offers harnesses that support it",
		(await page.locator("[data-model-error]").textContent()) ===
			"Add an API key to use this model." &&
			(await page
				.locator("[data-run-with] button:visible")
				.allTextContents()
				.then((names) => names.map((name) => name.trim()).join())) ===
				"Nod only,Pi,OpenCode",
	);
	await page.locator("#provider-secret").fill("anthropic-example");
	await page.locator("[data-harness=pi]").click();
	await save.click();
	check(
		"nod: a provider with a key joins the targets that were ready",
		(await verdict("anthropic")) === "Ready" &&
			(await story.locator("[data-inference][data-quoted]").count()) === 4 &&
			(await routes()) ===
				JSON.stringify([
					...defaultRoutes.slice(0, 2),
					{
						tag: "anthropic",
						model: "claude-haiku-5-5",
						key: "anthropic-example",
						free: false,
						harness: "pi",
					},
					...defaultRoutes.slice(2),
				]),
	);
	await story.locator("[data-node=ai]").click();
	await page.locator("[data-rules] [value=private]").check();
	await page.locator("[data-routing] [type=submit]").click();
	check(
		"nod: HoBo AI's rules can keep chats on this device",
		(await routes()) === JSON.stringify([{ tag: "browser" }]) &&
			(await verdict("kilo")) === "Blocked" &&
			(await fullScreen.getAttribute("href"))?.endsWith(
				"/examples/app/?ai=private#nod",
			) === true,
	);
	await page.evaluate(() => {
		location.hash = "#hello";
	});
	await page.locator("[data-story=hello]").waitFor();
	check(
		"nod: switching apps closes the preview without blocking the guide",
		(await page.locator("[data-story=hello]").isVisible()) &&
			(await page.locator("[data-preview]").isHidden()) &&
			(await panel.locator("iframe").count()) === 0,
	);
	await page.locator("[data-story=hello] [data-node=source]").click();
	await page.locator("[data-pick=nod]").click();
	await run.click();
	await status
		.getByText("Checking for an open Nod session")
		.waitFor({ state: "attached" });
	check(
		"nod: reopening waits until the last session has saved",
		await page.evaluate(() => {
			const controls: NodTestWindow = window;
			return controls.nodStarts === 2;
		}),
	);
	await finishStop("Nod could not save its data before stopping.");
	await starts(3);
	await finishStart();
	await status.getByText("Nod is running.").waitFor();
	check(
		"nod: reopening reports a session that could not save",
		(await status.textContent())?.includes("could not save its data") === true,
	);
	await page.close();
}

async function verifyDataPath(browser: Browser, width: number) {
	const page = await openPage(browser, { viewport: { width, height: 844 } });
	await page.goto(`${origin}/HoBo/examples/#nod`);
	await page.locator(".guide-layout[aria-busy=false]").waitFor();
	const details = page.locator("[data-story=nod] [data-nod-data]");
	const row = async (id: string) =>
		(await details.locator(`[data-data-path=${id}]`).textContent()) ?? "";
	await details.locator("summary").focus();
	await page.keyboard.press("Enter");
	await details.locator("ul").waitFor();
	check(
		`nod data: the keyboard opens it before the app runs at ${width}px`,
		(await page.locator("[data-app=nod]").isHidden()) &&
			(await page.evaluate(
				() => document.documentElement.scrollWidth <= window.innerWidth,
			)),
	);
	const model = await row("model");
	check(
		`nod data: with only a model, chats go to hosted models unless kept here at ${width}px`,
		model.includes("Hosted models receive your conversation") &&
			model.includes("Free ones may keep chats and train on them") &&
			model.includes("Keep chats on this device"),
	);
	const apps = await row("apps");
	check(
		`nod data: a managed app sends its content through n8n and Composio at ${width}px`,
		apps.includes("can’t reach them here") &&
			apps.includes("pass through n8n’s connection service and Composio"),
	);
	const sharing = await row("sharing");
	const defaults = sharingDefaults(nodRevision);
	check(
		`nod data: disabled sharing names Nod's defaults and HoBo's override at ${width}px`,
		sharing.includes(`usage sharing ${defaults.usage}`) &&
			sharing.includes(`conversation traces ${defaults.traces}`) &&
			sharing.includes("HoBo turns both off here") &&
			(await details.textContent())?.includes("Settings → Privacy & data") ===
				true,
	);
	await details.locator("div").evaluate(
		(body, unknown) => {
			body.innerHTML = unknown;
		},
		dataPath(sharingDefaults("unreviewed")),
	);
	const unknown = (await details.textContent()) ?? "";
	check(
		`nod data: an unknown default makes no privacy claim at ${width}px`,
		unknown.includes("haven’t confirmed") &&
			unknown.includes("Settings → Privacy & data") &&
			!/on this device|turns both off|starts with/u.test(unknown),
	);
	await page.context().close();
}

async function verifyAppDetails(browser: Browser, width: number) {
	const page = await openPage(browser, { viewport: { width, height: 900 } });
	page.setDefaultTimeout(20_000);
	for (const app of listedApps) {
		await page.goto(`${origin}/HoBo/examples/#${app.page.anchor}`);
		await page.reload();
		await page.locator(".guide-layout[aria-busy=false]").waitFor();
		const story = page.locator(`[data-story=${app.page.anchor}]`);
		const details = story.locator("[data-app-details]");
		await details.locator("> summary").focus();
		await page.keyboard.press("Enter");
		const text = (await details.textContent()) ?? "";
		check(
			`app details: ${app.id} opens by keyboard and matches the catalog at ${width}px`,
			(await details.locator("> ul").isVisible()) &&
				app.requirements.every((item) => text.includes(item)) &&
				(await page.evaluate(
					() => document.documentElement.scrollWidth <= window.innerWidth,
				)),
		);
		if (app.developer) {
			const { endpoints, failures, cleanup } = app.developer;
			check(
				`app details: ${app.id} shows its answers, fixes and cleanup at ${width}px`,
				[
					...endpoints.map(({ result }) => result),
					...failures.map(({ fix }) => fix),
					...cleanup,
				].every((line) => text.includes(line)),
			);
		}
		for (const backend of app.backends ?? []) {
			const panel = details.locator(`[data-backend=${backend.id}]`);
			await panel.locator("> summary").focus();
			await page.keyboard.press("Enter");
			const shown = (await panel.textContent()) ?? "";
			check(
				`app details: ${backend.name} answers for all four features at ${width}px`,
				(await panel.locator("li").count()) === 4 &&
					(await panel.locator("li").last().isVisible()) &&
					[
						backend.sql,
						backend.authentication,
						backend.files,
						backend.realtime,
					].every((feature) =>
						shown.includes("next" in feature ? feature.next : feature.run.date),
					) &&
					(await page.evaluate(
						() => document.documentElement.scrollWidth <= window.innerWidth,
					)),
			);
		}
		const passed = details.locator("[data-passed-on]");
		check(
			`app details: ${app.id} names the last test of every target at ${width}px`,
			(text.match(/Test: /gu) ?? []).length === app.targets.length &&
				(text.match(/Test: Never run/gu) ?? []).length ===
					app.targets.filter(({ run }) => !run).length &&
				(
					await passed.evaluateAll((notes) =>
						notes.map((note) => ({
							date: note.getAttribute("data-passed-on") ?? "",
							expired: note.checkVisibility(),
						})),
					)
				).every(
					({ date, expired }) =>
						expired !== isLiveRunCurrent({ date }, Date.now()),
				),
		);
		if (await story.evaluate((node) => node.hasAttribute("data-described"))) {
			const above = await story
				.locator("[data-node=source] strong span")
				.boundingBox();
			const below = await details.locator("> summary").boundingBox();
			check(
				`app details: ${app.id} keeps the app switch clear of its details at ${width}px`,
				above !== null && below !== null && above.y + above.height <= below.y,
			);
			await story.locator("[data-node=source]").click();
			const menu = page.locator("dialog[open] [data-pick=nod]");
			const canLeave = await menu.isVisible();
			check(
				`app details: ${app.id} offers no way to run it at ${width}px`,
				canLeave &&
					(await page.locator("[data-run]").isHidden()) &&
					(await story.locator("[data-target]").count()) === 0 &&
					app.targets.every(({ id, deploy }) => id === "computer" || !deploy),
			);
			await menu.click();
			check(
				`app details: Nod can run again after ${app.id} at ${width}px`,
				(await page.locator("[data-run]").isVisible()) &&
					(await story.isHidden()),
			);
			continue;
		}
		const ready = await story
			.locator("[data-target]:not([data-not-ready])")
			.evaluateAll((nodes) =>
				nodes.map((node) => node.getAttribute("data-target")),
			);
		const listed = await story
			.locator("[data-target]")
			.evaluateAll((nodes) =>
				nodes.map((node) => node.getAttribute("data-target")),
			);
		check(
			`app details: ${app.id} offers only targets the catalog can deploy at ${width}px`,
			listed.length > 0 &&
				app.targets
					.filter(({ id }) => listed.includes(id))
					.every(({ id, deploy }) => ready.includes(id) === deploy),
		);
	}
	for (const app of community) {
		await page.goto(`${origin}/HoBo/examples/#${app.id}`);
		await page.reload();
		await page.locator(".guide-layout[aria-busy=false]").waitFor();
		const story = page.locator(`[data-story="${app.id}"]`);
		const details = story.locator("[data-app-details]");
		await details.locator("> summary").focus();
		await page.keyboard.press("Enter");
		check(
			`community app: ${app.id} says HoBo has not verified it and how to install it at ${width}px`,
			(await story
				.getByText("Not verified by HoBo", { exact: true })
				.isVisible()) &&
				(await details.getByText(app.commands.start).isVisible()) &&
				(await page.locator("[data-run]").isHidden()) &&
				(await page.evaluate(
					() => document.documentElement.scrollWidth <= window.innerWidth,
				)),
		);
	}
	await page.clock.setFixedTime(Date.now() + 2 * LIVE_RUN_WINDOW_MS);
	for (const { id, page: story } of listedApps) {
		await page.goto(`${origin}/HoBo/examples/#${story.anchor}`);
		await page.reload();
		await page.locator(".guide-layout[aria-busy=false]").waitFor();
		const details = page.locator(
			`[data-story=${story.anchor}] [data-app-details]`,
		);
		await details.locator("> summary").click();
		const passed = details.locator("[data-passed-on]");
		check(
			`app details: ${id} marks an old test as expired at ${width}px`,
			await passed.evaluateAll((notes) =>
				notes.every((note) => note.checkVisibility()),
			),
			`${await passed.count()} passing tests`,
		);
	}
	await page.context().close();
}

async function verifyNodInstall(browser: Browser, width: number) {
	const page = await openPage(browser, { viewport: { width, height: 900 } });
	page.setDefaultTimeout(20_000);
	await page.goto(`${origin}/HoBo/examples/#nod`);
	await page.locator(".guide-layout[aria-busy=false]").waitFor();
	const story = page.locator("[data-story=nod]");
	const details = story.locator("[data-nod-install]");
	const summary = details.locator("summary");
	const fits = () =>
		page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		);
	const focused = (locator: Locator) =>
		locator.evaluate((el) => el === document.activeElement);
	check(
		`nod install: the page says whether HoBo hosts Nod before anything opens at ${width}px`,
		(await summary.isVisible()) &&
			(await summary.textContent())?.includes(
				releaseView(nodRelease(Date.now())).summary,
			) === true,
	);
	await story.locator("[data-nod-data] summary").focus();
	await page.keyboard.press("Tab");
	const reached = await focused(summary);
	await page.keyboard.press("Enter");
	const [guide, commands, install] = [
		details.locator("a").nth(0),
		details.locator("a").nth(1),
		details.locator("a").nth(2),
	];
	await install.waitFor();
	await page.keyboard.press("Tab");
	const guideReached = await focused(guide);
	await page.keyboard.press("Tab");
	const commandsReached =
		(await focused(commands)) &&
		(await commands.getAttribute("href")) === "/HoBo/guide/nod/#progress" &&
		(await commands.getAttribute("target")) === "_blank";
	await page.keyboard.press("Tab");
	check(
		`nod install: the keyboard opens it and reaches every link at ${width}px`,
		reached &&
			guideReached &&
			commandsReached &&
			(await focused(install)) &&
			(await fits()),
	);
	check(
		`nod install: the link keeps the app and opens the owner page on this computer at ${width}px`,
		(await install.getAttribute("href")) ===
			`http://127.0.0.1:8790/operations?app=${nod.name}` &&
			(await install.getAttribute("target")) === "_blank" &&
			(await install.getAttribute("rel")) === "noreferrer" &&
			(await details.textContent())?.includes("only while it runs") === true,
	);
	const refused = nodRelease(Date.now());
	const reasons = refused.admitted
		? []
		: refused.refusals.map(({ message }) => message);
	const release = details.locator("[data-nod-release]");
	check(
		`nod release: a direct link shows every reason the server gives at ${width}px`,
		JSON.stringify(await release.locator("li").allTextContents()) ===
			JSON.stringify(reasons) && (await fits()),
	);
	check(
		`nod install: links look like links at ${width}px`,
		await details
			.locator("a")
			.evaluateAll((links) =>
				links.every((link) =>
					getComputedStyle(link).textDecorationLine.includes("underline"),
				),
			),
	);
	const noPurchase = async () => {
		const controls = await page
			.locator("button:visible, a:visible, input[type=submit]:visible")
			.allTextContents();
		return !controls.some((text) =>
			/\b(?:buy|purchase|checkout|pay|order|subscribe)\b/iu.test(text),
		);
	};
	check(
		`nod install: no control offers a purchase at ${width}px`,
		await noPurchase(),
	);
	if (shots)
		await page.screenshot({
			path: join(shots, `nod-install-${width}.png`),
			fullPage: true,
		});
	await story.locator("[data-node=route]:visible").click();
	const dialog = page.locator("[data-routing]");
	const local = dialog.locator("[data-nod-install]");
	const hiddenFirst = await local.isHidden();
	await dialog.locator("[name=nod-model][value=local]").check();
	check(
		`nod install: choosing the bundled model shows the same install steps at ${width}px`,
		hiddenFirst &&
			(await local.locator("a").nth(1).isVisible()) &&
			(await dialog.locator("[data-hosting]").isHidden()) &&
			(await noPurchase()) &&
			(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)),
	);
	if (shots) {
		await local.scrollIntoViewIfNeeded();
		await page.screenshot({
			path: join(shots, `nod-install-rules-${width}.png`),
		});
	}
	await page.context().close();
}

async function verifyOwnModels(browser: Browser) {
	const page = await openPage(browser);
	page.setDefaultTimeout(20_000);
	await page.goto(`${origin}/HoBo/examples/#nod`);
	await page.locator(".guide-layout[aria-busy=false]").waitFor();
	const target = (tag: string) =>
		page.locator(`[data-story=nod] [data-inference=${tag}]`);
	const save = page.locator("[data-policy] [data-done]");
	await target("kilo").click();
	await page.locator("[name=route-here]").uncheck();
	await save.click();
	check(
		"nod: a target can be turned off",
		(await target("kilo").locator("[data-verdict]").textContent()) === "Off",
	);
	await target("openrouter").click();
	await page.locator("#provider-secret").fill("openrouter-example");
	await save.click();
	const terms =
		(await page.locator("[data-publish-terms]").textContent()) ?? "";
	check(
		"nod: a published copy's free providers are named even with a key here",
		terms.includes("Kilo’s terms") &&
			terms.includes("OpenRouter’s terms") &&
			terms.includes("Free models may train on your chats."),
	);
	await page.locator("[data-story=nod] [data-target=netlify]").click();
	const destination = page.locator("[data-destination]");
	await destination.locator("[name=include-provider]").uncheck();
	await destination.locator("[data-save]").click();
	check(
		"nod: with a key and no cloud copy, only full screen uses free models",
		(await page.locator("[data-publish-terms]").textContent())?.startsWith(
			"Full screen leaves your key out and accepts Kilo’s terms",
		) === true,
	);
	await target("openai").click();
	await page.locator("[data-edit-endpoint]").click();
	await page.locator("[data-api-url]").fill("http://localhost:1234");
	await page.locator("[data-custom-model]").fill("mine");
	await page.locator("[data-custom-in]").fill("0");
	await page.locator("[data-custom-out]").fill("0");
	await page.locator("[data-loopback] input").check();
	await save.click();
	await page.locator("[data-story=nod] [data-node=ai]").click();
	await page.locator("[data-rules] [value=free]").check();
	await page.locator("[data-routing] [type=submit]").click();
	check(
		"nod: a free custom server still answers when only free models are allowed",
		(await target("openai").locator("[data-verdict]").textContent()) ===
			"Ready",
	);
	await page.close();
}

const exposes = (page: Page, secrets: readonly string[]) =>
	page.evaluate((values) => {
		const shown = [
			location.href,
			document.documentElement.outerHTML,
			...Array.from(document.querySelectorAll("input"), ({ value }) => value),
		];
		return values.some((value) => shown.some((text) => text.includes(value)));
	}, secrets);

async function verifyChoices(browser: Browser, width: number) {
	const page = await openPage(browser, { viewport: { width, height: 844 } });
	page.setDefaultTimeout(20_000);
	const ready = () => page.locator(".guide-layout[aria-busy=false]").waitFor();
	const story = page.locator("[data-story]:visible");
	const verdict = (selector: string) =>
		story.locator(`${selector} [data-verdict]`).textContent();
	const destination = page.locator("[data-destination]");
	const provider = page.locator("[data-policy]");
	const editor = page.locator("[data-routing]");
	const secrets = ["vercel-choice-secret", "openai-choice-secret"] as const;
	const chooseRule = async (node: "route" | "ai", rule: string) => {
		await story.locator(`[data-node=${node}]:visible`).click();
		await editor.locator(`[name=rule][value=${rule}]`).check();
		await editor.locator("[type=submit]").click();
	};
	const swap = async (id: string) => {
		await story.locator("[data-node=source]:visible").click();
		await page.locator(`[data-pick=${id}]`).click();
		await page.locator(`[data-story=${id}]`).waitFor();
	};
	const choices = () => {
		const { hash, searchParams } = new URL(page.url());
		return `${[...searchParams].map((pair) => pair.join("=")).join("&")}${hash}`;
	};
	const routed = async () =>
		(await story.locator("[data-route-plan]").textContent()) ===
			"Routes to This browser" &&
		(await verdict("[data-target=netlify]")) === "Off" &&
		(await verdict("[data-inference=kilo]")) === "Off" &&
		(await verdict("[data-inference=anthropic]")) === "Blocked";
	const kept = "rule=standby&off=netlify&ai=free&ai-off=kilo";

	await page.goto(`${origin}/HoBo/examples/?prefer=economy#gateway`);
	await ready();
	check(
		`choices: a gateway link keeps its own rule at ${width}px`,
		choices() === "prefer=economy#gateway",
		choices(),
	);
	await swap("nod");
	await story.locator("[data-target=netlify]").click();
	await destination.locator("[name=include-provider]").uncheck();
	await destination.locator("[data-save]").click();
	await story.locator("[data-target=vercel]").click();
	await destination.locator("[name=sandbox-key]").fill(secrets[0]);
	await destination.locator("[data-save]").click();
	await story.locator("[data-inference=kilo]").click();
	await provider.locator("[name=route-here]").uncheck();
	await provider.locator("[data-done]").click();
	await story.locator("[data-inference=openai]").click();
	await provider.locator("#provider-secret").fill(secrets[1]);
	await provider.locator("[data-done]").click();
	await page.waitForFunction(
		() =>
			document.querySelector<HTMLInputElement>("#provider-secret")?.value ===
			"",
	);
	check(
		`choices: tokens are in use but not in the page or its address at ${width}px`,
		(await verdict("[data-target=vercel]")) === "Ready" &&
			(await verdict("[data-inference=openai]")) === "Ready" &&
			!(await exposes(page, secrets)),
	);
	await chooseRule("route", "standby");
	await chooseRule("ai", "free");
	check(
		`choices: the address holds only rules and targets at ${width}px`,
		choices() === `${kept}#nod`,
		choices(),
	);
	await page.reload();
	await ready();
	check(
		`choices: a refresh keeps rules and targets but no token at ${width}px`,
		(await routed()) &&
			(await verdict("[data-target=vercel]")) === "Add token" &&
			choices() === `${kept}#nod` &&
			!(await exposes(page, secrets)),
		choices(),
	);
	await page.goBack();
	await page.locator("[data-story=gateway]").waitFor();
	check(
		`choices: going back adds them beside the gateway's own rule at ${width}px`,
		choices() === `prefer=economy&${kept}#gateway`,
		choices(),
	);
	await page.reload();
	await ready();
	await swap("nod");
	check(
		`choices: going back and refreshing another example keeps them at ${width}px`,
		(await routed()) && choices() === `${kept}#nod`,
		choices(),
	);
	await chooseRule("route", "all");
	await chooseRule("ai", "all");
	await story.locator("[data-target=netlify]").click();
	await destination.locator("[name=include-provider]").check();
	await destination.locator("[data-save]").click();
	await story.locator("[data-inference=kilo]").click();
	await provider.locator("[name=route-here]").check();
	await provider.locator("[data-done]").click();
	check(
		`choices: the defaults leave the address clean at ${width}px`,
		choices() === "#nod" &&
			(await page.evaluate(
				() => document.documentElement.scrollWidth <= window.innerWidth,
			)),
		choices(),
	);
	await page.goto(`${origin}/HoBo/examples/#hello?start=9`);
	await ready();
	await chooseRule("route", "private");
	await page.locator("[data-run]").click();
	await shows(page, "app");
	await backToRouting(page);
	await chooseRule("route", "standby");
	await page.goForward();
	await shows(page, "app");
	check(
		`choices: browser history never brings back an old rule at ${width}px`,
		choices() === "rule=standby#hello?start=9" &&
			(await page.locator("[data-app=hello] iframe").isVisible()),
		choices(),
	);
	await page.context().close();
}

async function verifyRetry(browser: Browser, width: number) {
	const page = await openPage(browser, { viewport: { width, height: 844 } });
	page.setDefaultTimeout(20_000);
	const token = "drop-retry-secret";
	let deployments = 0;
	let answer!: () => void;
	const held = new Promise<void>((resolve) => {
		answer = resolve;
	});
	await page.route(`${NETLIFY}/**`, async (route) => {
		const request = route.request();
		const { pathname } = new URL(request.url());
		if (pathname.endsWith("/drop/token"))
			return route.fulfill({ json: { token } });
		if (request.method() === "POST") deployments++;
		await held;
		if (request.method() === "GET")
			return route.fulfill({
				json: { id: "deploy", site_id: "site", state: "error" },
			});
		return route.fallback();
	});
	const ready = () => page.locator(".guide-layout[aria-busy=false]").waitFor();
	const run = page.locator("[data-run]");
	const story = page.locator("[data-story=hello]");
	const failed = async () =>
		(await page.locator("[data-message]").textContent())?.includes(
			"Netlify hasn’t confirmed the deployment.",
		) === true &&
		(await story
			.locator("[data-target=netlify] [data-verdict]")
			.textContent()) === "Failed" &&
		!(await page.locator("[data-copies] a").count());
	await page.goto(`${origin}/HoBo/examples/?off=browser#nod`);
	await ready();
	await page.locator("[data-story=nod] [data-node=source]:visible").click();
	await page.locator("[data-pick=hello]").click();
	await run.click();
	await page.locator("[data-guide][data-state=checking]").waitFor();
	await page.goBack();
	answer();
	await settled(page);
	check(
		`retry: going back during a run keeps its app and address at ${width}px`,
		(await story.isVisible()) && new URL(page.url()).hash === "#hello",
		page.url(),
	);
	check(
		`retry: a failed verification offers no link to open at ${width}px`,
		(await failed()) && deployments === 1,
		`${deployments} deployment(s)`,
	);
	await story.locator("[data-target=netlify]").click();
	await page.locator("[data-destination] [data-save]").click();
	await run.click();
	await settled(page);
	check(
		`retry: checks the same copy instead of deploying again at ${width}px`,
		(await failed()) && deployments === 1,
		`${deployments} deployment(s)`,
	);
	await page.reload();
	await ready();
	await run.click();
	await settled(page);
	check(
		`retry: a refresh first still makes no second deployment at ${width}px`,
		(await failed()) && deployments === 1 && !(await exposes(page, [token])),
		`${deployments} deployment(s)`,
	);
	await page.context().close();
}

async function verifySignIn(page: Page, provider: Locator) {
	let challenge = "";
	let exchanged = false;
	const context = page.context();
	const signInPage = (url: URL) =>
		url.hostname === "openrouter.ai" && url.pathname === "/auth";
	const keyExchange = "https://openrouter.ai/api/v1/auth/keys";
	await context.route(signInPage, async (route) => {
		const asked = new URL(route.request().url()).searchParams;
		challenge = asked.get("code_challenge") ?? "";
		const back = new URL(asked.get("callback_url") ?? "");
		back.searchParams.set("code", "code-example");
		back.searchParams.set("state", asked.get("state") ?? "");
		await route.fulfill({ status: 302, headers: { location: back.href } });
	});
	await context.route(keyExchange, async (route) => {
		const sent = route.request().postDataJSON();
		exchanged =
			sent.code === "code-example" &&
			createHash("sha256").update(sent.code_verifier).digest("base64url") ===
				challenge;
		await route.fulfill({
			json: { key: "sk-or-example" },
			headers: { "access-control-allow-origin": "*" },
		});
	});
	await provider.click();
	const opened = context.waitForEvent("page");
	await page.locator("[data-sign-in]").click();
	const tab = await opened;
	await page.locator("[data-key-note]").getByText("Signed in.").waitFor();
	if (!tab.isClosed()) await tab.waitForEvent("close");
	check("nod: OpenRouter sign-in proves the tab that started it", exchanged);
	await page.locator("[data-policy] [data-done]").click();
	await context.unroute(signInPage);
	await context.unroute(keyExchange);
}

async function verifyPanes(page: Page, story: Locator) {
	const size = page.viewportSize();
	await page.setViewportSize({ width: 390, height: 844 });
	const ai = story.locator("[data-node=ai]");
	const app = story.locator("[data-node=source]");
	const inView = async (node: Locator) => {
		const box = await node.boundingBox();
		return box !== null && box.x >= 0 && box.x + box.width <= 390;
	};
	const started = (await inView(app)) && !(await inView(ai));
	const settled = (left: boolean) =>
		page.waitForFunction((atStart) => {
			const map = document.querySelector("[data-inference-map]");
			if (!map) return false;
			const end = map.scrollWidth - map.clientWidth;
			return end > 0 && Math.abs(map.scrollLeft - (atStart ? 0 : end)) < 2;
		}, left);
	await story.locator("[data-pane=ai]").click();
	await settled(false);
	const moved = (await inView(ai)) && !(await inView(app));
	await story.locator("[data-pane=deploy]").click();
	await settled(true);
	check(
		"nod: a narrow map moves between deployment and AI routing",
		started && moved && (await inView(app)),
	);
	if (size) await page.setViewportSize(size);
}

async function verifyHosting(browser: Browser) {
	const page = await openPage(browser, {
		viewport: { width: 390, height: 844 },
	});
	page.setDefaultTimeout(10_000);
	await page.clock.setFixedTime("2026-12-24T12:00:00Z");
	await page.goto(`${origin}/HoBo/examples/#agent`);
	await page.locator(".guide-layout[aria-busy=false]").waitFor();
	const editor = page.locator("[data-routing]");
	const hosting = editor.locator("[data-hosting]");
	const open = () =>
		page.locator("[data-story=agent] [data-node=route]:visible").click();
	const apply = editor.locator("[type=submit]");
	const limit = hosting.locator("[name=hosting-limit]");
	const ends = hosting.locator("[name=credit-expires]");
	const compare = hosting.locator("[data-key=compare]");
	const heading = compare.locator("> summary");
	const headline = () => hosting.locator("[data-recommended]").textContent();
	const personal = () =>
		compare.locator('[data-key="Netlify Personal"] b').textContent();
	const over = hosting.locator("[data-key=details] dd").last();

	await open();
	await hosting.locator("[name=credit-provider]").selectOption("netlify");
	check(
		"hosting: an unfinished credit blocks Apply and shows no plan",
		(await headline()) === "Check the limit and credit" &&
			(await apply.isDisabled()) &&
			(await compare.count()) === 0,
	);
	await hosting.locator("[name=credit-amount]").fill("8");
	const costs: (string | null)[] = [];
	for (const date of ["2027-02-01", "2026-12-24", "2027-02-01"]) {
		await ends.fill(date);
		costs.push(await personal());
	}
	check(
		"hosting: an $8 credit counts until it expires",
		costs.join() === "USD 1.00,USD 9.00,USD 1.00",
		costs.join(),
	);
	await limit.fill("0");
	const strict = await over.textContent();
	await limit.fill("1");
	check(
		"hosting: a new limit changes which plans are over it",
		!!strict?.includes("Netlify Personal") &&
			!(await over.textContent())?.includes("Netlify Personal"),
		strict ?? "",
	);
	await heading.focus();
	await page.keyboard.press("Enter");
	const back = compare.getByRole("button", {
		name: "Back to the recommendation",
	});
	const rows = await compare.locator("details").count();
	for (let i = 0; i <= rows; i++) await page.keyboard.press("Tab");
	const reached = await back.evaluate((el) => el.matches(":focus"));
	await page.keyboard.press("Enter");
	check(
		"hosting: a keyboard at 390 px compares and goes back with inputs kept",
		reached &&
			(await compare.getAttribute("open")) === null &&
			(await heading.evaluate((el) => el.matches(":focus"))) &&
			(await limit.inputValue()) === "1" &&
			(await ends.inputValue()) === "2027-02-01" &&
			(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth)),
	);
	await apply.click();

	const consent = page.locator("[name=include-tasks]");
	await page.locator("[data-import-tasks] summary").click();
	await consent.check();
	await open();
	await apply.click();
	const kept = await consent.isChecked();
	await open();
	await limit.fill("2");
	await page.keyboard.press("Escape");
	const cancelled = await consent.isChecked();
	await open();
	await limit.fill("2");
	await apply.click();
	check(
		"hosting: only an applied change clears an open confirmation",
		kept && cancelled && !(await consent.isChecked()),
	);

	await consent.check();
	await page.clock.setFixedTime("2026-12-25T12:00:00Z");
	const run = page.locator("[data-run]");
	await run.click();
	check(
		"hosting: a new day asks for the confirmation again before it runs",
		!(await consent.isChecked()) &&
			(await page.locator("[data-step]").textContent()) ===
				"Your hosting plan changed",
	);

	await page.locator("[data-story=agent] [data-target=browser]").click();
	const target = page.locator("[data-destination]");
	await target.locator("[name=include-provider]").uncheck();
	await target.locator("[data-save]").click();
	await open();
	const moved = await headline();
	await hosting.locator("[name=hosting-region]").selectOption("European Union");
	check(
		"hosting: a region without a price says what to change",
		moved === "Recommended: move to new hosting" &&
			(await headline()) === "No plan fits yet" &&
			(await hosting
				.getByText("Change the region to Anywhere to consider")
				.isVisible()),
		moved ?? "",
	);
	await page.context().close();
}

async function verifyModelStep(browser: Browser, width: number) {
	const page = await openPage(browser, { viewport: { width, height: 844 } });
	page.setDefaultTimeout(10_000);
	await page.clock.setFixedTime("2026-12-24T12:00:00Z");
	const changes: string[] = [];
	page.on("request", (request) => {
		if (request.method() !== "GET" || request.url().startsWith(NETLIFY))
			changes.push(request.url());
	});
	await page.goto(`${origin}/HoBo/examples/#nod`);
	await page.locator(".guide-layout[aria-busy=false]").waitFor();
	const editor = page.locator("[data-routing]");
	const step = editor.locator("[data-model-step]");
	const hosting = editor.locator("[data-hosting]");
	const status = step.locator("[data-model-status]");
	const route = page.locator("[data-story=nod] [data-node=route]:visible");
	const answer = (value: string) => step.locator(`[value=${value}]`);
	const accept = step.locator("[name=model-charge]");
	const apply = editor.locator("[type=submit]");
	const tabTo = async (target: Locator) => {
		for (let i = 0; i < 40; i++) {
			if (await target.evaluate((el) => el.matches(":focus"))) return true;
			await page.keyboard.press("Tab");
		}
		return false;
	};
	const open = async () => {
		await route.focus();
		await page.keyboard.press("Enter");
	};

	await open();
	check(
		`nod model: no hosting plan shows before a model is chosen at ${width}px`,
		(await hosting.isHidden()) &&
			(await accept.isHidden()) &&
			(await status.textContent()) === "Choose a model to see hosting plans.",
	);
	await tabTo(answer("plan"));
	await page.keyboard.press("Space");
	const asked = await hosting.isHidden();
	const visibleText = async (region: string) =>
		(
			await step
				.locator(region)
				.locator("dt, dd")
				.filter({ visible: true })
				.allTextContents()
		).join("\n");
	const facts = await visibleText("[data-model-facts]");
	const unknowns = await visibleText("[data-model-unconfirmed]");
	check(
		`nod model: a plan shows its charge, recipient and next step at ${width}px`,
		asked &&
			[
				"Your own Plus or Pro plan",
				"OpenAI bills",
				"Sign in with ChatGPT",
			].every((text) => facts.includes(text)),
		facts,
	);
	check(
		`nod model: remote sign-in, quota and policy read as unknown at ${width}px`,
		[
			"Sign-in on a rented server",
			"Usage limit",
			"Data policy",
			"Where chats are processed",
		].every((label) => unknowns.includes(`${label}\nUnknown.`)),
		unknowns,
	);
	const reached = await tabTo(accept);
	await page.keyboard.press("Space");
	check(
		`nod model: the keyboard accepts the charge and reaches a plan at ${width}px`,
		reached &&
			(await hosting.isVisible()) &&
			(await hosting.getByText("free model routes").first().isVisible()) &&
			(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth)),
	);
	const region = hosting.locator("[name=hosting-region]");
	const kept = await tabTo(region);
	await page.keyboard.press("ArrowDown");
	check(
		`nod model: a region warns that chats can leave it at ${width}px`,
		kept &&
			!!(
				await hosting.locator("[data-model-region]").textContent()
			)?.startsWith("Your chats may leave the European Union"),
	);
	const limit = hosting.locator("[name=hosting-limit]");
	await limit.fill("20");
	await answer("plan").focus();
	await page.keyboard.press("ArrowDown");
	const renewed =
		(await answer("api").isChecked()) &&
		!(await accept.isChecked()) &&
		(await hosting.isHidden());
	await page.keyboard.press("ArrowUp");
	check(
		`nod model: each new charge needs its own confirmation at ${width}px`,
		renewed && !(await accept.isChecked()) && (await hosting.isHidden()),
	);

	const study = step.locator("[name=model-study]");
	const trace = step.locator("[data-model-trace]");
	await tabTo(step.locator("details:not([data-nod-install]) > summary"));
	await page.keyboard.press("Enter");
	const silent = await trace.isHidden();
	await study.check();
	await answer("none").check();
	const events: ModelDeclared[] = JSON.parse(await trace.inputValue());
	check(
		`nod model: only a consented choice and its time are recorded at ${width}px`,
		silent &&
			events.map(({ choice }) => choice).join() === "none" &&
			events.every(
				(event) => Object.keys(event).join() === "kind,choice,elapsedMs",
			),
		await trace.inputValue(),
	);
	await study.uncheck();
	const help = step.locator("[data-model-help] a");
	check(
		`nod model: no usable model offers help and no plan at ${width}px`,
		(await hosting.isHidden()) &&
			(await accept.isHidden()) &&
			(await help.isVisible()) &&
			(await help.getAttribute("target")) === "_blank" &&
			(await apply.isEnabled()),
	);
	await tabTo(apply);
	await page.keyboard.press("Enter");
	const back = await route.evaluate((el) => el.matches(":focus"));
	const stayed = new URL(page.url()).hash === "#nod";
	await open();
	check(
		`nod model: leaving returns to Nod with nothing set up or held at ${width}px`,
		back &&
			stayed &&
			(await answer("none").isChecked()) &&
			(await limit.inputValue()) === "20" &&
			(await page.locator("[data-copies]").isHidden()) &&
			(await page.locator("[data-app=nod]").isHidden()) &&
			changes.length === 0,
		changes.join(),
	);
	await answer("plan").check();
	await accept.check();
	for (const typed of ["1500", "15000"]) await limit.fill(typed);
	const refused = await apply.isDisabled();
	await answer("none").check();
	await apply.click();
	await open();
	check(
		`nod model: an invalid hosting limit is never saved at ${width}px`,
		refused && (await limit.inputValue()) === "20",
		await limit.inputValue(),
	);
	await page.context().close();
}

async function verifyExecutionLabels(browser: Browser, width: number) {
	const page = await openPage(browser, { viewport: { width, height: 844 } });
	page.setDefaultTimeout(10_000);
	await page.goto(`${origin}/HoBo/examples/#nod`);
	await page.locator(".guide-layout[aria-busy=false]").waitFor();
	const dialog = page.locator("[data-destination]");
	const label = dialog.locator("[data-execution-label]");
	const tabTo = async (target: Locator) => {
		for (let i = 0; i < 100; i++) {
			if (await target.evaluate((el) => el.matches(":focus"))) return;
			await page.keyboard.press("Tab");
		}
		throw new Error("Tab never reached the control");
	};
	const seen: (string | null)[] = [];
	const target = (id: string) =>
		page.locator(`[data-story=nod] [data-target=${id}]`);
	for (const id of ["browser", "netlify", "vercel"]) {
		await tabTo(target(id));
		await page.keyboard.press("Enter");
		seen.push(await label.textContent());
		if (id !== "vercel") await page.keyboard.press("Escape");
	}
	await tabTo(dialog.locator("[name=sandbox-key]"));
	await page.keyboard.type("example-token");
	await tabTo(dialog.locator("[data-save]"));
	await page.keyboard.press("Enter");
	await tabTo(target("vercel"));
	await page.keyboard.press("Enter");
	seen.push(await label.textContent());
	check(
		`labels: a keyboard reads where each target runs at ${width}px`,
		seen.join() ===
			"Runs in this browser,Live, not verified,Needs your account,Live, not verified" &&
			(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)),
		seen.join(" · "),
	);
	await page.keyboard.press("Escape");

	const provider = page.locator("[data-policy]");
	const read = async () =>
		models.push(await provider.locator("[data-execution-label]").textContent());
	const models: (string | null)[] = [];
	const press = async (control: Locator) => {
		await tabTo(control);
		await page.keyboard.press("Enter");
	};
	const model = (id: string) =>
		page.locator(`[data-story=nod] [data-inference=${id}]`);
	await press(model("kilo"));
	await read();
	await page.keyboard.press("Escape");
	await press(model("openai"));
	await read();
	await tabTo(provider.locator("#provider-secret"));
	await page.keyboard.type("example-key");
	await read();
	await press(provider.locator("[data-edit-endpoint]"));
	await tabTo(provider.locator("[data-api-url]"));
	await page.keyboard.press("ControlOrMeta+A");
	await page.keyboard.type("http://localhost:1234");
	await read();
	await tabTo(
		provider.getByRole("link", { name: "About these labels", exact: true }),
	);
	if (shots)
		await page.screenshot({ path: join(shots, `provider-label-${width}.png`) });
	await page.goto(`${origin}/HoBo/examples/#gateway`);
	await page.locator(".guide-layout[aria-busy=false]").waitFor();
	await press(page.locator("[data-story=gateway] [data-provider=anthropic]"));
	await read();
	await tabTo(provider.locator("#provider-secret"));
	await page.keyboard.type("example-key");
	await read();
	await page.keyboard.press("Escape");
	await page.locator(".guide").evaluate((el) => {
		el.dataset.remembered = "anthropic";
	});
	const anthropic = page.locator(
		"[data-story=gateway] [data-provider=anthropic]",
	);
	await press(anthropic);
	await read();
	await press(provider.locator("[data-edit-endpoint]"));
	await provider.locator("[data-api-url]").fill("http://localhost:1234");
	await provider.locator("[data-custom-model]").fill("mine");
	await provider.locator("[data-custom-in]").fill("0");
	await provider.locator("[data-custom-out]").fill("0");
	await provider.locator("[data-loopback] input").check();
	await press(provider.locator("[data-done]"));
	await press(anthropic);
	await read();
	await press(provider.locator("[data-edit-endpoint]"));
	await read();
	check(
		`labels: a keyboard reads where each model provider runs at ${width}px`,
		models.join() ===
			"Live, not verified,Needs your account,Live, not verified,Runs on this computer,Needs your account,Live, not verified,Live, not verified,Runs on this computer,Live, not verified" &&
			(await provider.evaluate((el) => el.scrollWidth <= el.clientWidth)),
		models.join(" · "),
	);
	await page.context().close();
}

async function verifyNotReady(browser: Browser) {
	const page = await openPage(browser, {
		viewport: { width: 390, height: 900 },
	});
	page.setDefaultTimeout(20_000);
	await page.addInitScript(() => {
		document.addEventListener("readystatechange", () => {
			const target = document.querySelector<HTMLElement>(
				"[data-story=hello] [data-target=netlify]",
			);
			if (!target) return;
			target.dataset.notReady = "true";
			target.dataset.evidence = JSON.stringify({
				mode: "live",
				availability: "unsupported",
			});
		});
	});
	await page.goto(`${origin}/HoBo/examples/#hello`);
	await page.locator(".guide-layout[aria-busy=false]").waitFor();
	const story = page.locator("[data-story=hello]");
	const netlify = story.locator("[data-target=netlify]");
	check(
		"not ready: the route plan leaves the target out",
		(await netlify.locator("[data-verdict]").textContent()) === "Not ready" &&
			!(await story.locator("[data-route-plan]").textContent())?.includes(
				"Netlify",
			),
	);
	await netlify.focus();
	await page.keyboard.press("Enter");
	const dialog = page.locator("dialog[open]");
	check(
		"not ready: the settings repeat the listing and can’t turn the target on",
		(await dialog.locator("[data-execution-label]").textContent()) ===
			"Not supported" &&
			(await dialog.locator("[data-key-link]").isHidden()) &&
			(await dialog.locator("[name=include-provider]").isDisabled()) &&
			!(await dialog.locator("[name=include-provider]").isChecked()),
	);
	await page.keyboard.press("Escape");
	await story.locator("[data-node=route]:visible").click();
	const costs =
		(await page.locator("[data-hosting] [data-key=compare]").textContent()) ??
		"";
	check(
		"not ready: the hosting advice never prices the target",
		costs.includes("Cloudflare") && !costs.includes("Netlify"),
	);
	await page.context().close();
}

async function verifyFullScreen(browser: Browser) {
	for (const width of [390, 1280]) {
		const page = await openPage(browser, { viewport: { width, height: 844 } });
		await page.goto(`${origin}/HoBo/examples/app/#hello`);
		const app = page.frameLocator("[data-app=hello] iframe");
		await app.getByRole("textbox").fill("Ada");
		await clickOnceDrawn(app.getByRole("button", { name: "Greet" }));
		await app.getByText("Hello, Ada!", { exact: true }).first().waitFor();
		check(
			`full screen: the app fills the page on its own at ${width}px`,
			(await page.locator("[data-app]:visible").count()) === 1 &&
				((await page.locator("[data-app=hello] iframe").boundingBox())
					?.height ?? 0) > 700 &&
				(await page.locator("[data-back]").getAttribute("href"))?.endsWith(
					"/examples/#hello",
				) === true,
		);
		await page.context().close();
	}
	const page = await openPage(browser);
	await page.goto(`${origin}/HoBo/examples/app/#native`);
	const details = page.locator("[data-app=native] [data-app-details]");
	await details.locator("summary").click();
	check(
		"full screen: the app still explains how it works",
		await details.locator("ul").isVisible(),
	);
	await page.context().close();
}

if (!existsSync(DIST)) {
	console.error(`dist not found at ${DIST} — run the site build first`);
	process.exit(1);
}

const server = await serve(DIST, PORT);
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const catalogRes = await fetch(`${origin}/HoBo/examples/index.json`);
check("catalog: /HoBo/examples/index.json responds", catalogRes.ok);
const { apps: listedApps, community } = (await catalogRes.json()) as {
	community: CommunityApp[];
	apps: (CatalogApp & {
		example?: { id: string; source: string; deployKind: string };
	})[];
};
const anchorsIn = (group: string) =>
	listedApps
		.filter(({ page }) => page.group === group)
		.map(({ page }) => page.anchor);
const picks = [
	...anchorsIn("web"),
	"ci",
	"gateway",
	"sandbox",
	...anchorsIn("interactive"),
	...community.map(({ id }) => id),
];
const catalog = listedApps.flatMap(({ example }) => example ?? []);
for (const id of ["hello-world"]) {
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
		const page = await openPage(browser);
		page.setDefaultTimeout(180_000);
		const pageErrors: string[] = [];
		const unexpectedRequests: string[] = [];
		await page.route("**/*", async (route) => {
			const request = route.request();
			const url = new URL(request.url());
			if (
				[
					"https://openrouter.ai/api/v1/models",
					"https://ai-gateway.vercel.sh/v1/models",
				].includes(url.href) &&
				request.method() === "GET" &&
				!request.headers().authorization &&
				!request.headers()["x-api-key"]
			) {
				const router = url.hostname === "openrouter.ai";
				const ids = router
					? ["google/gemma-4-31b-it:free", "meta-llama/llama-3.3-70b-instruct"]
					: ["meta/llama-3.3-70b"];
				const data = ids.map((id) => ({
					id,
					name: id.includes("llama") ? "Llama 3.3" : "Gemma 4",
					type: "language",
					modalities: { input: ["text"], output: ["text"] },
					architecture: {
						input_modalities: ["text"],
						output_modalities: ["text"],
					},
					supported_parameters: ["max_tokens"],
					pricing: router
						? id.endsWith(":free")
							? { prompt: "0", completion: "0" }
							: { prompt: "0.0000006", completion: "0.0000008" }
						: { input: "0.0000007", output: "0.0000007" },
				}));
				await route.fulfill({ json: { data } });
				return;
			}
			if (
				url.pathname.includes("/api/") && !url.href.startsWith(NETLIFY)
					? true
					: url.origin !== origin &&
						!url.href.startsWith(NETLIFY) &&
						["fetch", "xhr"].includes(request.resourceType())
			) {
				unexpectedRequests.push(url.pathname);
				await route.abort();
				return;
			}
			await route.fallback();
		});
		page.on("response", (response) => {
			if (response.status() === 404)
				unexpectedRequests.push(new URL(response.url()).pathname);
		});
		page.on("pageerror", (error) => pageErrors.push(error.message));
		await page.goto(`${origin}/HoBo/examples/`, { waitUntil: "networkidle" });

		const run = page.locator("[data-run]");
		const pickTarget = (id: string) =>
			page.locator(`[data-story]:visible [data-target=${id}]`);
		for (const id of ["nod", "hello", "agent", "workerd", "native"]) {
			await page.goto(`${origin}/HoBo/examples/?demo=${id}#${id}`);
			await page.locator(".guide-layout[aria-busy=false]").waitFor();
			const verdicts = await page
				.locator("[data-story]:visible [data-target]")
				.evaluateAll((items) =>
					items.map(
						(el) =>
							`${el.getAttribute("data-target")}:${el.querySelector("[data-verdict]")?.textContent}`,
					),
				);
			check(
				`guide: ${id} routes to every ready target without a choice`,
				(await run.isEnabled()) &&
					verdicts.join(",") ===
						(id === "workerd"
							? "browser:Ready,cloudflare:Set up"
							: "browser:Ready,cloudflare:Set up,netlify:Ready,vercel:Add token"),
				verdicts.join(","),
			);
			await page.locator("[data-open-connections]").click();
			check(
				"guide: " +
					id +
					" shares GitHub setup and keeps owner sign-in off Pages",
				(await page.locator("[data-link-github]").isVisible()) &&
					!(await page.locator("[data-vault]").isVisible()) &&
					new URL(
						await page
							.locator("[data-desktop-link]")
							.evaluate((a) => (a as HTMLAnchorElement).href),
					).hash === `#${id}`,
			);
			await page.keyboard.press("Escape");
			await pickTarget("cloudflare").click();
			const dialog = page.locator("[data-destination]");
			check(
				`guide: ${id} sets up Cloudflare from its target`,
				(await dialog.locator("[data-live-link]").isVisible()) &&
					(await dialog.locator("[data-execution-label]").textContent()) ===
						"Not supported" &&
					new URL(
						await dialog
							.locator("[data-live-link]")
							.evaluate((a) => (a as HTMLAnchorElement).href),
					).hash === `#${id}`,
			);
			await page.keyboard.press("Escape");
		}
		const node = (name: string) =>
			page.locator(`[data-story]:visible [data-node=${name}]:visible`);
		async function swap(id: string) {
			await node("source").click({ timeout: 5000 });
			await page.locator(`[data-pick=${id}]`).click({ timeout: 5000 });
		}
		await page.setViewportSize({ width: 850, height: 900 });
		check(
			"guide: only the source node opens the app catalog",
			(await page.locator(".guide-menu").count()) === 1 &&
				!(await page.locator("[data-pick]:visible").count()),
		);
		await node("source").click();
		check(
			"guide: one app picker describes every example",
			(await page.locator(".catalog-copy span:visible").count()) ===
				picks.length && (await node("source").isVisible()),
		);
		await page.keyboard.press("Escape");
		const editor = page.locator("[data-routing]");
		const rule = (id: string) =>
			editor.locator(`[name=rule][value="${id}"]`).check({ timeout: 5000 });
		const amount = (value: string) =>
			editor.locator(`[data-amount="${value}"]`).click({ timeout: 5000 });
		const apply = () =>
			editor.locator("[type=submit]").click({ timeout: 5000 });
		const plan = page.locator("[data-story]:visible [data-route-plan]");
		const target = page.locator("[data-destination]");
		await swap("nod");
		await node("route").click();
		await rule("private");
		await page.keyboard.press("Escape");
		check(
			"guide: cancelling a rule leaves the routes untouched",
			(await plan.textContent()) === "Routes to This browser + Netlify",
		);
		await pickTarget("vercel").click();
		await target.locator("[name=sandbox-key]").fill("example");
		await target.locator("[data-save]").click();
		await swap("hello");
		check(
			"guide: a token adds a target to the pool for every app",
			(await plan.textContent()) ===
				"Routes to This browser + Netlify + Vercel",
		);
		await pickTarget("vercel").click();
		await target.locator("[name=include-provider]").uncheck();
		await target.locator("[data-save]").click();
		await node("route").click();
		await rule("single");
		await apply();
		check(
			"guide: a one-target rule routes to the first ready cloud",
			(await plan.textContent()) === "Routes to Netlify",
		);
		await node("route").click();
		await rule("private");
		check(
			"guide: app routes have a fixed free budget",
			(await editor.locator("[data-no-cost]").isVisible()) &&
				!(await editor.locator("[data-cost-options]").isVisible()),
		);
		const hosting = editor.locator("[data-hosting]");
		const compare = hosting.locator("[data-key=compare]");
		const costRows = () =>
			compare.locator("details > summary").allTextContents();
		const headline = () => hosting.locator("[data-recommended]").textContent();
		const privateCosts = await costRows();
		await rule("all");
		const allCosts = await costRows();
		check(
			"guide: hosting costs follow the chosen rule",
			privateCosts.join() === "This browser (selected)USD 0.00" &&
				allCosts.length > 1 &&
				allCosts.includes(privateCosts.join()),
			allCosts.join(),
		);
		check(
			"guide: one hosting plan is recommended, with no promised saving",
			(await headline()) === "Recommended: keep your current hosting" &&
				(await hosting.getByText("It does not promise a saving").count()) === 1,
		);
		await rule("private");
		await apply();
		check(
			"guide: private mode blocks every cloud",
			(await plan.textContent()) === "Routes to This browser" &&
				(await pickTarget("netlify")
					.locator("[data-verdict]")
					.textContent()) === "Blocked",
		);
		await run.click();
		const greeting = page.frameLocator("[data-app=hello] iframe");
		await greeting.getByRole("textbox").fill("Ada", { timeout: 10000 });
		await clickOnceDrawn(greeting.getByRole("button", { name: "Greet" }));
		await greeting
			.getByText("Hello, Ada!", { exact: true })
			.first()
			.waitFor({ timeout: 5000 });
		await settled(page);
		check(
			"guide: a private app publishes nothing",
			(await page.locator("[data-copies][hidden]").count()) === 1 &&
				(await page.locator("[data-step]").textContent()) ===
					"Running on This browser",
		);
		const closeApp = page.locator("[data-close-app]");
		await backToRouting(page);
		await closeApp.click();
		await node("route").click();
		await rule("all");
		await apply();
		for (const [id, selector] of [
			["ci", "[data-target=github]"],
			["gateway", "[data-provider=openai]"],
			["sandbox", "[data-target=boat]"],
			["workerd", "[data-target=cloudflare]"],
			["agent", "[data-target=netlify]"],
			["native", "[data-target=browser]"],
			["nod", "[data-target=netlify]"],
			["hello", "[data-target=browser]"],
		]) {
			await swap(id);
			check(
				`guide: source switches to ${id} and its own destinations`,
				(await page.locator(`[data-story=${id}] ${selector}`).isVisible()) &&
					(await node("route").isVisible()) &&
					!(await page.locator("[data-preview]").isVisible()),
			);
		}
		await page.setViewportSize({ width: 1280, height: 720 });
		await swap("hello");
		await run.click();
		await settled(page);
		check(
			"guide: one click runs the app here and on every ready cloud",
			(await page.locator("[data-step]").textContent()) ===
				"Running on This browser + Netlify" &&
				(await page
					.locator("[data-copies] a", { hasText: "Open site" })
					.getAttribute("target")) === "_blank" &&
				(await page.locator("[data-full-screen]").getAttribute("href")) ===
					"/HoBo/examples/app/#hello",
		);
		await shows(page, "app");
		const routing = page.locator("[data-story=hello]");
		const preview = page.locator("[data-preview]");
		check(
			"guide: a finished deployment replaces routing with the app",
			(await routing.isHidden()) && (await preview.isVisible()),
		);
		await backToRouting(page);
		check(
			"guide: the breadcrumb returns to routing with the app still running",
			(await routing.isVisible()) &&
				(await preview.isHidden()) &&
				(await preview.locator("iframe").count()) === 1,
		);
		await page.goForward();
		await shows(page, "app");
		await page.goBack();
		await shows(page, "routing");
		await page.locator("[data-view-app]").click();
		await shows(page, "app");
		check(
			"guide: browser history and View app switch between both views",
			(await routing.isHidden()) && (await preview.isVisible()),
		);
		const app = page.frameLocator("[data-preview] iframe");
		const name = app.getByRole("textbox");
		await name.fill("Ada");
		await name.press("Enter");
		const greeted = app.getByText("Hello, Ada!", { exact: true }).first();
		await greeted.waitFor();
		check(
			"guide: the keyboard sends a greeting in the running app",
			await greeted.isVisible(),
		);

		await page.reload();
		await page.locator(".guide-layout[aria-busy=false]").waitFor();
		check(
			"guide: a live copy survives a reload",
			(await pickTarget("netlify").locator("[data-verdict]").textContent()) ===
				"Live",
		);
		await run.click();
		await name.waitFor();
		check("guide: the app runs again after a reload", await name.isEditable());
		await settled(page);
		await backToRouting(page);
		await swap("native");
		let resume!: () => void;
		const hold = new Promise<void>((resolve) => {
			resume = resolve;
		});
		await page.route(
			"**/browser/native.js",
			async (route) => {
				await hold;
				await route.continue();
			},
			{ times: 1 },
		);
		await run.click();
		await page
			.locator("[data-app=native][aria-busy=true]")
			.waitFor({ state: "attached" });
		await settled(page);
		check(
			"guide: routing stays in view while the Linux app starts",
			(await pickTarget("browser").isVisible()) &&
				/checklist/iu.test(
					(await page.locator("[data-message]").textContent()) ?? "",
				),
		);
		resume();
		const canvas = page.locator("[data-screen] canvas");
		await canvas.waitFor({ timeout: 30000 });
		for (const key of ["1", "2", "3"]) await canvas.press(key);
		await page.waitForFunction(
			() => {
				const canvas = document.querySelector<HTMLCanvasElement>(
					"[data-screen] canvas",
				);
				const pixel = canvas
					?.getContext("2d")
					?.getImageData(78, 114, 1, 1).data;
				return pixel?.[0] === 255 && pixel[1] === 206 && pixel[2] === 86;
			},
			undefined,
			{ timeout: 10000 },
		);
		check("guide: native app lights the tent after keyboard input", true);
		await backToRouting(page);
		await closeApp.click();
		const positions = (selector: string) =>
			page.locator(selector).evaluateAll((items) =>
				JSON.stringify([
					window.scrollX,
					window.scrollY,
					...items.map((el) => {
						const { x, y, width, height } = el.getBoundingClientRect();
						return [x, y, width, height];
					}),
				]),
			);
		const anchors =
			"[data-story=gateway] [data-node], [data-model-id], [data-settings-open], [data-run]";
		const providers = page.locator("[data-provider=openrouter]");
		const winner = page.locator("[data-model-winner]");
		let showPrices!: () => void;
		const prices = new Promise<void>((resolve) => {
			showPrices = resolve;
		});
		await page.route("https://openrouter.ai/api/v1/models", async (route) => {
			await prices;
			await route.fallback();
		});
		await page.setViewportSize({ width: 390, height: 844 });
		await swap("gateway");
		await providers.evaluate((el) => el.scrollIntoView({ block: "center" }));
		const waiting = await positions(anchors);
		await providers.click();
		const filter =
			"[data-policy] header, #provider-secret, [data-find-model], [data-policy] [data-done]";
		const loading = await positions(filter);
		showPrices();
		await page
			.locator("[data-model-options] input:checked")
			.waitFor({ timeout: 5000 });
		check(
			"guide: late prices keep mobile provider controls and the route in place",
			loading === (await positions(filter)) &&
				waiting === (await positions(anchors)),
		);
		await page.keyboard.press("Escape");
		check(
			"guide: closing mobile filters preserves scroll and run position",
			waiting === (await positions(anchors)),
		);
		await page.setViewportSize({ width: 1280, height: 720 });
		check(
			"guide: four providers with native Anthropic as the first choice",
			(await page.locator("[data-provider]").count()) === 4 &&
				((await winner.textContent()) ?? "").includes("Anthropic"),
		);
		const demo = page.locator("[data-budget-demo]");
		const impact = page.locator("[data-model-impact]");
		const source = page.locator("[data-rate-source]");
		await demo.click();
		check(
			"gateway: missing live pair uses dated direct rates",
			(await source.getAttribute("href")) ===
				"https://developers.openai.com/api/docs/pricing" &&
				(
					(await page.locator("[data-token-rates]").textContent()) ?? ""
				).includes("$0.4 input / $1.6 output"),
		);
		check(
			"gateway: a tighter limit skips Sonnet and compares both estimates",
			((await winner.textContent()) ?? "").includes("GPT-4.1 mini") &&
				((await impact.textContent()) ?? "").includes(
					"less than Claude Sonnet",
				) &&
				(await page
					.locator("[data-provider=anthropic] [data-model-status]")
					.textContent()) === "Over limit",
		);
		await page.locator("[data-gateway-rule=only]").click();
		check(
			"gateway: locking the over-budget provider stops the question",
			((await winner.textContent()) ?? "").includes("No route") &&
				((await impact.textContent()) ?? "").includes("No question sent"),
		);
		await page.locator("[data-gateway-rule=economy]").click();
		check(
			"gateway: lowest price picks the free offer",
			((await winner.textContent()) ?? "").includes("Gemma 4"),
		);
		await page.locator("[data-gateway-rule=quality]").click();
		await demo.click();
		check(
			"gateway: raising the budget restores the preferred model",
			((await winner.textContent()) ?? "").includes("Claude Sonnet") &&
				(await page
					.locator("[data-provider=openai] [data-model-status]")
					.textContent()) === "Backup 1",
		);
		await node("route").evaluate((el) =>
			el.scrollIntoView({ block: "center" }),
		);
		const stage = await positions(anchors);
		await node("route").click();
		const controls =
			"[data-routing] header, [data-routing] footer button, [data-amount], [name=rule]";
		const original = await positions(controls);
		await editor.locator("[data-custom]").click();
		await editor.locator("[name=amount]").fill("0.01");
		check(
			"guide: editing the budget keeps the diagram and controls in place",
			stage === (await positions(anchors)) &&
				original === (await positions(controls)),
		);
		await rule("only");
		await amount("0");
		check(
			"guide: price preview can block a locked model without changing the current plan",
			(
				(await editor.locator("[data-prediction]").textContent()) ?? ""
			).includes("No eligible") &&
				((await winner.textContent()) ?? "").includes("Anthropic"),
		);
		await amount("0.05");
		check(
			"guide: changing the rule and estimate keeps the actions in place",
			original === (await positions(controls)),
		);
		await apply();
		await providers.evaluate((el) => el.scrollIntoView({ block: "center" }));
		const beforeFilter = await positions(anchors);
		await providers.click();
		check(
			"guide: opening the provider filter leaves the page in place",
			beforeFilter === (await positions(anchors)),
		);
		await page.locator("[data-find-model]").fill("llama");
		await page.locator("[data-model-options] input").check();
		await page.locator("[data-policy] [data-done]").click();
		check(
			"guide: search selects an actual catalog model and restores focus",
			beforeFilter === (await positions(anchors)) &&
				(await providers.evaluate((el) => document.activeElement === el)) &&
				((await winner.textContent()) ?? "").includes("OpenRouter · Llama"),
		);
		await page.locator('[data-price="0"]').click();
		check(
			"guide: locked paid model cannot exceed a free budget",
			((await winner.textContent()) ?? "").includes("No route"),
		);
		await page.locator('[data-price="0.5"]').click();
		check(
			"guide: static visitors can price a request without a key",
			(await run.isVisible()) &&
				((await run.textContent()) ?? "").includes("Add API key"),
		);
		const examples = [
			[
				"anthropic",
				"claude-sonnet-5-5",
				"https://api.anthropic.com/v1/messages",
			],
			["openai", "gpt-4.1-nano", "https://api.openai.com/v1/chat/completions"],
			[
				"openrouter",
				"meta-llama/llama-3.3-70b-instruct",
				"https://openrouter.ai/api/v1/chat/completions",
			],
			[
				"vercel",
				"meta/llama-3.3-70b",
				"https://ai-gateway.vercel.sh/v1/chat/completions",
			],
		] as const;
		for (const [tag, model, endpoint] of examples) {
			let sent = false;
			await page.route(endpoint, async (route) => {
				const request = route.request();
				const native = tag === "anthropic";
				sent =
					request.method() === "POST" &&
					request.postDataJSON().model === model &&
					(native
						? constantTimeEqual(
								request.headers()["x-api-key"],
								`${tag}-example`,
							) &&
							request.headers()["anthropic-dangerous-direct-browser-access"] ===
								"true"
						: constantTimeEqual(
								request.headers().authorization,
								`Bearer ${tag}-example`,
							));
				await route.fulfill({
					json: native
						? {
								model,
								content: [{ type: "text", text: "Tokyo" }],
								usage: { input_tokens: 20, output_tokens: 2 },
							}
						: {
								model,
								choices: [{ message: { content: "Tokyo" } }],
								usage: { prompt_tokens: 20, completion_tokens: 2 },
							},
				});
			});
			const provider = page.locator(`[data-provider=${tag}]`);
			await provider.click();
			await page
				.locator(`[name=gateway-model][value="${model}"]`)
				.check({ timeout: 5000 });
			await page.locator("#provider-secret").fill(`${tag}-example`);
			await page.locator("[data-policy] [data-done]").click();
			await run.click();
			await page
				.locator("[data-guide][data-state=done] [data-output]")
				.waitFor({ timeout: 6000 });
			check(
				`guide: ${tag} sends only the selected model and clears the key`,
				sent &&
					((await page.locator("[data-output]").textContent()) ?? "").includes(
						"Tokyo",
					) &&
					(await provider.getAttribute("data-routed")) !== null &&
					((await run.textContent()) ?? "").includes("Add API key"),
			);
		}
		await page.locator("[data-gateway-rule=auto]").click();
		const summary = page.locator("[data-task-summary]");
		await page.locator("[data-task-sample=fact]").click();
		check(
			"gateway: auto routes a light fact to nano",
			((await winner.textContent()) ?? "").includes("nano") &&
				((await summary.textContent()) ?? "").includes("MMLU"),
		);
		await page.locator("[data-task-sample=proof]").click();
		check(
			"gateway: auto requires frontier capability for a proof",
			((await winner.textContent()) ?? "").includes("Sonnet") &&
				((await summary.textContent()) ?? "").includes("Terminal-Bench"),
		);
		await page.locator('[data-price="0.2"]').click();
		check(
			"gateway: insufficient budget cannot downgrade a proof",
			((await winner.textContent()) ?? "").includes("No route"),
		);
		await page.locator("[data-settings-open]").click();
		await page
			.locator('[data-story="gateway"] [data-host="cloudflare"]')
			.click();
		await page.locator("[data-runtime] [data-done]").click();
		await swap("ci");
		const ci = page.locator("[data-story=ci]");
		check(
			"guide: GitHub setup runs on this site with no local test or companion",
			!(await ci.locator("[data-place]").count()) &&
				!(await page.locator("[data-connect]").isVisible()) &&
				((await run.textContent()) ?? "").includes("Connect GitHub"),
		);
		for (const [limit, runner] of [
			["2", "blacksmith"],
			["0", "github"],
		]) {
			if (limit === "2") {
				await ci.locator("[data-target=blacksmith]").click();
				check(
					"guide: runner setup is separate from routing",
					(await page.locator("[data-runner-fields]").isVisible()) &&
						!(await editor.isVisible()),
				);
				await page.keyboard.press("Escape");
				await node("route").click();
				await amount("2");
				await rule("price");
				check(
					"guide: lowest price selects GitHub even when Blacksmith fits",
					(
						(await editor.locator("[data-prediction]").textContent()) ?? ""
					).includes("GitHub"),
				);
				await rule("preferred");
				await apply();
			} else await ci.locator(`[data-limit="${limit}"]`).click();
			check(
				"guide: " +
					limit +
					" cents routes to " +
					runner +
					" without a dispatch",
				(await ci
					.locator(`[data-quoted][data-target=${runner}]`)
					.isVisible()) &&
					((await ci.locator("[data-winner]").textContent()) ?? "").includes(
						"estimated",
					),
			);
		}
		const registration = page.context().waitForEvent("request", {
			predicate: (req) =>
				req.url().startsWith("https://github.com/settings/apps/new?") &&
				req.method() === "POST",
			timeout: 10000,
		});
		await page
			.context()
			.route(
				"https://github.com/**",
				(route) => route.fulfill({ contentType: "text/html", body: "" }),
				{ times: 1 },
			);
		await run.click();
		const form = new URLSearchParams((await registration).postData() ?? "");
		const manifest = JSON.parse(form.get("manifest") ?? "{}");
		const callback = `${origin}/HoBo/examples/github/`;
		check(
			"guide: both GitHub steps return to the current site",
			manifest.redirect_url === callback &&
				manifest.setup_url === callback &&
				(await fetch(callback)).ok,
		);
		await page.locator("[data-cancel]").click();
		await page
			.locator("[data-guide][data-state=error]")
			.waitFor({ timeout: 10000 });
		check(
			"guide: registration can be cancelled without sending a test",
			await run.isEnabled(),
		);
		await swap("gateway");
		check(
			"guide: hosted gateway requires the companion on Pages",
			(await page.locator("[data-connect]").isVisible()) &&
				!(await run.isVisible()),
		);
		await swap("sandbox");
		const sandbox = page.locator("[data-story=sandbox]");
		const providerList = await sandbox
			.locator("[data-target]")
			.evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-target")));
		check(
			"guide: sandbox starts at provider comparison",
			providerList.join(",") === "agent37,boat,e2b" &&
				(await sandbox
					.locator("[data-target=agent37][data-quoted]")
					.isVisible()),
		);
		const keys = page.locator("[data-destination]");
		for (const provider of providerList) {
			await sandbox.locator(`[data-target=${provider}]`).click();
			check(
				"guide: " +
					provider +
					" opens provider setup without collecting credentials on Pages",
				(await keys.locator("[data-key-link]").isVisible()) &&
					!(await keys.locator("[name=sandbox-key]").isVisible()) &&
					!(await editor.isVisible()),
			);
			if (provider === "agent37")
				await keys.locator("[name=include-provider]").uncheck();
			await keys.locator("[data-save]").click();
		}
		check(
			"guide: disabling Agent 37 changes the quote to Boat",
			await sandbox.locator("[data-target=boat][data-quoted]").isVisible(),
		);
		await page.locator("[data-check-code]").click();
		await page.locator("[data-guide][data-state=done] [data-output]").waitFor();
		check(
			"guide: Linux checks the calculation without claiming a remote run",
			((await page.locator("[data-output]").textContent()) ?? "").includes(
				"$39",
			) && !(await sandbox.locator("[data-routed]").count()),
		);
		await node("route").click();
		await rule("vm");
		await amount("0.02");
		check(
			"guide: no eligible VM at 0.02 cents",
			(
				(await editor.locator("[data-prediction]").textContent()) ?? ""
			).includes("No route"),
		);
		await editor.locator("[data-custom]").click();
		await editor.locator("[name=amount]").fill("0.03");
		await apply();
		check(
			"guide: exact fractional budget highlights Boat",
			await page.locator("[data-target=boat][data-quoted]").isVisible(),
		);
		await run.click();
		check(
			"guide: sandbox setup hands off to the companion",
			await page.locator("[data-connect]").isVisible(),
		);
		const setup = new URL(
			await page
				.locator("[data-live-link]")
				.evaluate((el) => el.getAttribute("href") ?? ""),
		);
		check(
			"guide: selecting virtual machines updates the setup link and eligible services",
			setup.searchParams.get("boxLimit") === "0.03" &&
				setup.searchParams.get("isolation") === "vm" &&
				setup.searchParams.get("omit") === "agent37" &&
				(await page
					.locator("[data-target=agent37][data-excluded]")
					.isVisible()) &&
				(await page
					.locator("[data-target=boat]:not([data-excluded])")
					.isVisible()),
		);
		await page.keyboard.press("Escape");
		check(
			"guide: no unexpected provider requests, bridge probes or 404s",
			unexpectedRequests.length === 0,
			unexpectedRequests.join(", "),
		);
		const limited = await openPage(browser, {
			viewport: { width: 390, height: 844 },
		});
		await limited.addInitScript(() => {
			Reflect.deleteProperty(WebAssembly, "Suspending");
			Object.defineProperty(navigator, "storage", {
				value: {
					getDirectory: async () => {
						throw new DOMException("Storage unavailable", "SecurityError");
					},
				},
			});
		});
		await limited.goto(`${origin}/HoBo/examples/#native`);
		await limited.locator(".guide-layout[aria-busy=false]").waitFor();
		const desktop = await limited
			.locator("[data-pick]")
			.evaluateAll((buttons) =>
				buttons.map((b) => b.getAttribute("data-pick")),
			);
		check(
			"guide: every app stays available when previews are unsupported",
			desktop.join(",") === picks.join(","),
			desktop.join(","),
		);
		check(
			"guide: an app this browser can’t run still routes to a cloud",
			(await limited
				.locator("[data-story=native] [data-target=browser] [data-verdict]")
				.textContent()) === "Unsupported" &&
				(await limited
					.locator("[data-story=native] [data-route-plan]")
					.textContent()) === "Routes to Netlify" &&
				(await limited.locator("[data-run]").isEnabled()),
		);
		await limited.locator("[data-story=native] [data-node=source]").click();
		check(
			"guide: mobile shows descriptions for every Bindle",
			(await limited.locator(".catalog-copy span:visible").count()) ===
				desktop.length,
		);
		await limited.keyboard.press("Escape");
		await limited.goto(`${origin}/HoBo/examples/#nod`);
		await limited.locator(".guide-layout[aria-busy=false]").waitFor();
		await limited.locator("[data-story=nod] [data-node=source]").click();
		await limited.locator("[data-pick=gateway]").click();
		await limited.locator("[data-settings-open]").click();
		await limited.locator("[name=models]").selectOption("device");
		await limited.locator("[data-runtime] [data-done]").click();
		check(
			"guide: local model has only the verified CPU route",
			(await limited.locator("[data-local-model]").isVisible()) &&
				!(await limited.getByText("WebGPU", { exact: true }).count()),
		);
		await limited.close();
		check(
			"page: no uncaught errors",
			pageErrors.length === 0,
			pageErrors.slice(0, 3).join(" · "),
		);
		for (const width of [390, 1440]) await verifyIntro(browser, width);
		for (const width of [390, 1440]) await verifyAppDetails(browser, width);
		await verifyNotReady(browser);
		for (const width of [390, 1440]) await verifyNodInstall(browser, width);
		await Promise.all([
			verifyHosting(browser),
			verifyNodPreview(browser),
			verifyModelStep(browser, 390),
			verifyModelStep(browser, 1440),
			verifyDataPath(browser, 390),
			verifyDataPath(browser, 1440),
			verifyOwnModels(browser),
			verifyFullScreen(browser),
			verifyExecutionLabels(browser, 390),
			verifyExecutionLabels(browser, 1440),
			verifyChoices(browser, 390),
			verifyChoices(browser, 1440),
			verifyRetry(browser, 390),
			verifyRetry(browser, 1440),
		]);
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
console.log("\ndist verified: the Examples page works as deployed.");
