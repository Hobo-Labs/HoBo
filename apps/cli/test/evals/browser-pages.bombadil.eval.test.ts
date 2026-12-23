import { type ChildProcess, spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PathEscapeError, resolveInside } from "@hobo/core/contained-path";
import { renderSecretCaptureHtml } from "@hobo/mcp";
import { repoPath } from "@hobo/repo-root";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
	createMcpOwnerChannel,
	createOwnerCaptureApp,
	INFISICAL_CLI_SESSION,
} from "../../src/mcp-owner-channel.js";
import { createInfisicalCaptureConnector } from "../../src/mcp-secret-capture.js";

// EVAL: HoBo's two browser pages, explored by Bombadil
// (https://github.com/antithesishq/bombadil) against LTL specs
// (test/bombadil/*.spec.ts): the secret-capture page the MCP server serves,
// and the GitHub App hand-off page. Bombadil clicks, types, pastes, goes back
// and forward and reloads at random; every property must hold at every state
// it reaches. Each spec is also run against a page broken on purpose, so a
// property that cannot fail proves nothing.

const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(here, "../..");
const specs = path.join(packageDir, "test/bombadil");
const site = repoPath(import.meta.url, "apps/site/public");
const bombadilCli = path.join(
	packageDir,
	"node_modules/@antithesishq/bombadil/bin/bombadil.js",
);
/** Playwright's Chromium, or the build its browsers directory holds. */
const browser =
	[
		process.env.PLAYWRIGHT_CHROMIUM_PATH ?? "",
		chromium.executablePath(),
		...(() => {
			const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
			if (root === undefined || !existsSync(root)) return [];
			const names = readdirSync(root);
			return [
				...names
					.filter((name) => /^chromium-\d+$/u.test(name))
					.map((name) => path.join(root, name, "chrome-linux64/chrome")),
				...names
					.filter((name) => /^chromium_headless_shell-\d+$/u.test(name))
					.map((name) =>
						path.join(
							root,
							name,
							"chrome-headless-shell-linux64/chrome-headless-shell",
						),
					),
			];
		})(),
	].find((candidate) => existsSync(candidate)) ?? "";
const runnable = browser !== "" && existsSync(bombadilCli);

/** Exploration budget per page (Bombadil's own limit, not a wait). */
const EXPLORE = "12s";

/** Scratch directories (browser profiles, traces), removed once at the end. */
const scratch: string[] = [];
const scratchDir = (prefix: string) => {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	scratch.push(dir);
	return dir;
};

const devtoolsMessage = z.object({
	id: z.number().optional(),
	params: z
		.object({ name: z.string().optional(), loaderId: z.string().optional() })
		.optional(),
	result: z
		.object({
			loaderId: z.string().optional(),
			errorText: z.string().optional(),
		})
		.optional(),
	error: z.object({ message: z.string() }).optional(),
});

async function onlyTab(endpoint: string) {
	for (;;) {
		const targets = z
			.array(z.object({ type: z.string(), webSocketDebuggerUrl: z.string() }))
			.parse(await (await fetch(`${endpoint}/json/list`)).json());
		const tab = targets.find((target) => target.type === "page");
		if (tab !== undefined) return tab.webSocketDebuggerUrl;
	}
}

async function finishFirstNavigation(endpoint: string, url: string) {
	const socket = new WebSocket(await onlyTab(endpoint));
	try {
		await new Promise<void>((resolve, reject) => {
			const loaded = new Set<string>();
			let wanted: string | undefined;
			socket.onopen = () => {
				for (const command of [
					{ id: 1, method: "Page.enable" },
					{
						id: 2,
						method: "Page.setLifecycleEventsEnabled",
						params: { enabled: true },
					},
					{ id: 3, method: "Page.navigate", params: { url } },
				])
					socket.send(JSON.stringify(command));
			};
			socket.onmessage = (event) => {
				const { id, params, result, error } = devtoolsMessage.parse(
					JSON.parse(String(event.data)),
				);
				const failure = error?.message ?? result?.errorText;
				if (failure !== undefined) reject(new Error(failure));
				if (id === 3) wanted = result?.loaderId;
				if (params?.name === "load" && params.loaderId !== undefined)
					loaded.add(params.loaderId);
				if (wanted !== undefined && loaded.has(wanted)) resolve();
			};
			socket.onclose = () =>
				reject(new Error(`Chromium closed the tab before loading ${url}`));
		});
	} finally {
		socket.close();
	}
}

async function openBlankBrowser() {
	const profile = scratchDir("hobo-bombadil-profile-");
	const child: ChildProcess = spawn(
		browser,
		[
			"--headless=new",
			"--no-sandbox",
			"--disable-gpu",
			// Under a loaded test run Chromium throttles a page it thinks is
			// in the background, and Bombadil's screenshots of it stall.
			"--disable-renderer-backgrounding",
			"--disable-background-timer-throttling",
			"--disable-backgrounding-occluded-windows",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			"about:blank",
		],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
	const endpoint = await new Promise<string>((resolve, reject) => {
		let seen = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			seen += chunk.toString();
			const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//u.exec(
				seen,
			)?.[1];
			if (port !== undefined) resolve(`http://127.0.0.1:${port}`);
		});
		child.once("exit", (code) =>
			reject(new Error(`Chromium exited (${code}) before listening`)),
		);
	});
	return {
		endpoint,
		async close() {
			const exited = new Promise((resolve) => child.once("exit", resolve));
			child.kill();
			await exited;
		},
	};
}

/** Bombadil explores `url` against `spec`; the violations it reports, if any. */
async function exploreOnce(url: string, spec: string) {
	const page = await openBlankBrowser();
	const output = scratchDir("hobo-bombadil-out-");
	try {
		await finishFirstNavigation(page.endpoint, url);
		const child = spawn(
			process.execPath,
			[
				bombadilCli,
				"browser",
				"test-external",
				"--remote-debugger",
				page.endpoint,
				"--exit-on-violation",
				"--time-limit",
				EXPLORE,
				"--output-path",
				output,
				"--output-path-overwrite",
				url,
				path.join(specs, spec),
			],
			{ cwd: packageDir, stdio: ["ignore", "pipe", "pipe"] },
		);
		let said = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			said += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			said += chunk.toString();
		});
		const code = await new Promise<number | null>((resolve) =>
			child.once("close", resolve),
		);
		const violated = [...said.matchAll(/^(\w+) was violated:\n(.*)$/gmu)].map(
			(match) => ({ property: match[1] ?? "", why: match[2] ?? "" }),
		);
		return { code, violated, said };
	} finally {
		await page.close();
	}
}

function interrupted(run: Awaited<ReturnType<typeof exploreOnce>>) {
	return (
		run.violated.length === 0 &&
		(/driver error/u.test(run.said) ||
			(run.code === 1 &&
				run.said.trim() ===
					"Error: timed out waiting for response for Page.getFrameTree"))
	);
}

it("distinguishes an interrupted frame query from a page violation", () => {
	const timeout = {
		code: 1,
		said: "Error: timed out waiting for response for Page.getFrameTree\n",
		violated: [],
	};
	expect(interrupted(timeout)).toBe(true);
	expect(interrupted({ ...timeout, code: 0 })).toBe(false);
	expect(interrupted({ ...timeout, code: null })).toBe(false);
	expect(
		interrupted({
			...timeout,
			said: "Error: timed out waiting for response for Page.navigate",
		}),
	).toBe(false);
	expect(
		interrupted({ ...timeout, said: `${timeout.said}unexpected failure` }),
	).toBe(false);
	expect(
		interrupted({
			...timeout,
			violated: [{ property: "safe", why: "exposed" }],
		}),
	).toBe(false);
});

async function explore(url: string, spec: string) {
	let run = await exploreOnce(url, spec);
	for (let again = 1; again < 3 && interrupted(run); again += 1)
		run = await exploreOnce(url, spec);
	return run;
}

function sitePage(pathname: string): string | undefined {
	const directory = pathname.replace(/^\/+|\/+$/gu, "");
	try {
		return resolveInside(
			site,
			directory === "" ? "index.html" : `${directory}/index.html`,
		);
	} catch (error) {
		if (error instanceof PathEscapeError) return undefined;
		throw error;
	}
}

/** A static server for `site/public`, with one route that may be overridden. */
async function serve(routes: Map<string, string>) {
	const server: Server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		const body =
			routes.get(url.pathname) ??
			(() => {
				const file = sitePage(url.pathname);
				return file !== undefined && existsSync(file)
					? readFileSync(file, "utf8")
					: undefined;
			})();
		if (body === undefined) {
			response.writeHead(404).end();
			return;
		}
		response
			.writeHead(200, { "content-type": "text/html; charset=utf-8" })
			.end(body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	// SAFETY: a server listening on a TCP port reports an AddressInfo.
	const { port } = server.address() as AddressInfo;
	return {
		origin: `http://127.0.0.1:${port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

const handoffPage = readFileSync(
	path.join(site, "github-app/index.html"),
	"utf8",
);
const GITHUB_ACTION = encodeURIComponent(
	"https://github.com/settings/apps/new?state=st_1",
);

let pages: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
	pages = await serve(
		new Map([
			// Broken on purpose: the code stays in the address bar.
			[
				"/broken/keeps-code/",
				handoffPage.replace(
					'history.replaceState(null, "", location.pathname);',
					"",
				),
			],
			// Broken on purpose: the script no longer matches its CSP hash.
			[
				"/broken/stale-csp/",
				handoffPage.replace('show("code");', 'show("code"); void 0;'),
			],
		]),
	);
});
afterAll(async () => {
	await pages?.close();
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!runnable)(
	"EVAL browser pages under Bombadil: every reachable state satisfies the spec",
	// Each case is one exploration of EXPLORE plus a browser start.
	{ timeout: 90_000, concurrent: true },
	() => {
		it.each([
			["bare", "/github-app/"],
			["GitHub's redirect with a code", "/github-app/?code=c0de_1&state=st_1"],
			[
				"a manifest to post to GitHub",
				`/github-app/#manifest=%7B%7D&action=${GITHUB_ACTION}`,
			],
			[
				"a manifest aimed anywhere but GitHub",
				`/github-app/#manifest=%7B%7D&action=${encodeURIComponent("https://evil.example/apps/new?state=x")}`,
			],
		])("GitHub App hand-off page, %s", async (_name, route) => {
			const run = await explore(
				`${pages.origin}${route}`,
				"github-app-handoff.spec.ts",
			);
			expect(run.violated, run.said).toEqual([]);
			expect(run.code, run.said).toBe(0);
		});

		it.each([
			[
				"keeps the code in the address bar",
				"/broken/keeps-code/?code=c0de_1&state=st_1",
				"nothing_left_in_the_address_bar",
			],
			[
				"no longer matches its CSP hash",
				"/broken/stale-csp/?code=c0de_1&state=st_1",
				// The CSP blocks the script, so nothing clears the code.
				"nothing_left_in_the_address_bar",
			],
		])(
			"the hand-off spec catches a page that %s",
			async (_name, route, property) => {
				const run = await explore(
					`${pages.origin}${route}`,
					"github-app-handoff.spec.ts",
				);
				expect(
					run.violated.map((violation) => violation.property),
					run.said,
				).toContain(property);
			},
		);

		it("secret-capture page the HoBo MCP server serves", async () => {
			const owner = createMcpOwnerChannel();
			const app = createOwnerCaptureApp({
				owner,
				connector: createInfisicalCaptureConnector({
					projectDir: mkdtempSync(path.join(tmpdir(), "hobo-bombadil-")),
				}),
				remote: false,
				elicit: async () => undefined,
			});
			try {
				const outcome = await app.callTool(
					"capture_secret",
					{ name: INFISICAL_CLI_SESSION },
					{ apps: false, formElicitation: false, urlElicitation: true },
				);
				const [{ url }] = z
					.object({
						kind: z.literal("error"),
						error: z.object({
							data: z.object({
								elicitations: z.tuple([z.object({ url: z.string().url() })]),
							}),
						}),
					})
					.parse(outcome).error.data.elicitations;
				const run = await explore(url, "secret-capture.spec.ts");
				expect(run.violated, run.said).toEqual([]);
				expect(run.code, run.said).toBe(0);
			} finally {
				await app.close();
			}
		});

		it("the capture spec catches a page that shows what was typed", async () => {
			const shows = await serve(
				new Map([
					[
						"/capture/cap_broken",
						renderSecretCaptureHtml({
							mode: "loopback",
							nonce: "n",
							ticket: {
								ticketId: "cap_broken",
								name: INFISICAL_CLI_SESSION,
								target: "handoff",
								label: "Infisical session",
								purpose: "Paste what Infisical copied.",
								charset: "printable",
								maxBytes: 4096,
								expiresAt: new Date(Date.now() + 600_000).toISOString(),
								key: { kty: "EC", crv: "P-256", x: "x", y: "y" },
							},
						}).replace('type="password"', 'type="text"'),
					],
				]),
			);
			try {
				const run = await explore(
					`${shows.origin}/capture/cap_broken#token`,
					"secret-capture.spec.ts",
				);
				expect(
					run.violated.map((violation) => violation.property),
					run.said,
				).toContain("the_value_is_never_shown");
			} finally {
				await shows.close();
			}
		});
	},
);
