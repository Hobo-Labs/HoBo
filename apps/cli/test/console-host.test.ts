import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { deploymentIdFor, persistSession } from "@hobo/commands";
import {
	CLOUD_EVENTS,
	createEventBackedRegistry,
	matchResource,
} from "@hobo/control-plane";
import { capabilityRegistryStream } from "@hobo/control-plane/capability-review";
import type { EventInput, JsonObject } from "@hobo/core";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { chromium, type Locator } from "playwright";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { openMarketplaceRegistry } from "./support/marketplace-registry.js";
import { CLIENT_ID, openOidcIssuer } from "./support/oidc-issuer.js";

const HOBO = fileURLToPath(new URL("../dist/bin/hobo.js", import.meta.url));
const HOBO_MCP = fileURLToPath(
	new URL("../dist/bin/hobo-mcp.js", import.meta.url),
);
const LIST = "/console/organizations";
const AUDIT = "/console/audit";
const PLAIN = "correct-horse-battery";
const TOKEN = `ghp_${"a1B2".repeat(9)}`;

let directory: string;
let origin: string;
let writeConfig: (path: string, extra?: JsonObject) => Promise<void>;
let configPath: string;
let issuer: Awaited<ReturnType<typeof openOidcIssuer>>;
let host: Awaited<ReturnType<typeof start>>;

async function freePort() {
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const address = probe.address();
	await new Promise((closed) => probe.close(closed));
	if (address === null || !(address instanceof Object))
		throw new Error("no port");
	return address.port;
}

const run = (...extra: readonly string[]) =>
	hobo(directory, "serve", "console", "--config", configPath, ...extra);

function commandEnvironment(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH ?? "",
		HOME: directory,
		HOBO_HOME: join(directory, "home"),
		NODE_NO_WARNINGS: "1",
		HOBO_BROKER_URI: "https://broker.example.test",
	};
	if (!process.env.NODE_V8_COVERAGE)
		env.NODE_COMPILE_CACHE = join(directory, "compiled");
	return env;
}

async function mcpPlan(cwd: string) {
	const child = spawn(process.execPath, [HOBO_MCP], {
		cwd,
		env: commandEnvironment(),
		stdio: ["pipe", "pipe", "ignore"],
	});
	onTestFinished(() => {
		child.kill();
	});
	const call = (id: number, method: string, params: JsonObject) =>
		child.stdin.write(
			`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
		);
	call(1, "initialize", {
		protocolVersion: "2025-06-18",
		clientInfo: { name: "test", version: "0" },
	});
	call(2, "tools/call", { name: "plan", arguments: { cwd, args: [] } });
	for await (const line of createInterface({ input: child.stdout })) {
		if (!line.includes('"id":2')) continue;
		child.kill();
		return line;
	}
	throw new Error("hobo-mcp ended without an answer");
}

async function hobo(cwd: string, ...args: readonly string[]) {
	const child: ChildProcess = spawn(process.execPath, [HOBO, ...args], {
		cwd,
		env: {
			...commandEnvironment(),
			NODE_EXTRA_CA_CERTS: issuer.certificatePath,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	for (const stream of [child.stdout, child.stderr])
		stream?.on("data", (chunk) => {
			output += String(chunk);
		});
	return { child, output: () => output, ended: once(child, "exit") };
}

async function start() {
	const running = await run("--port", new URL(origin).port);
	const failed = running.ended.then(() => {
		throw new Error(`The console stopped early: ${running.output()}`);
	});
	const ready = vi.waitFor(
		() => expect(running.output()).toContain(`${origin}/console on`),
		{ timeout: 60_000 },
	);
	await Promise.race([ready, failed]);
	failed.catch(() => {});
	return {
		output: running.output,
		async stop() {
			running.child.kill("SIGTERM");
			expect((await running.ended)[0]).toBe(0);
		},
	};
}

async function signIn(person: string) {
	const jar = new Map<string, string>();
	const visit = async (path: string, init: RequestInit = {}) => {
		const answer = await fetch(new URL(path, origin), {
			redirect: "manual",
			...init,
			headers: {
				origin,
				cookie: [...jar].map((pair) => pair.join("=")).join("; "),
			},
		});
		for (const cookie of answer.headers.getSetCookie()) {
			const [name = "", value = ""] = (cookie.split(";")[0] ?? "").split("=");
			jar.set(name, value);
		}
		return answer;
	};
	const begun = await visit("/console/sign-in/work");
	const chooser = await issuer.fetchImpl(begun.headers.get("location") ?? "");
	const links = [
		...(await chooser.text()).matchAll(/href="([^"]+)">([^<]+)</gu),
	];
	const link = links.find(([, , name]) => name === person)?.[1] ?? "";
	const answer = await visit(link.replaceAll("&amp;", "&"));
	return {
		answer,
		visit,
		async post(path: string, fields: Record<string, string>) {
			const page = await (await visit(LIST)).text();
			const _csrf = /name="_csrf" value="([^"]+)"/u.exec(page)?.[1] ?? "";
			return visit(path, {
				method: "POST",
				body: new URLSearchParams({ _csrf, ...fields }),
			});
		},
	};
}

async function launch() {
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	const browser = await chromium.launch(
		executablePath ? { executablePath } : {},
	);
	onTestFinished(() => browser.close());
	return browser;
}

async function recordDeployment(
	project: string,
	id: string,
	identity?: Readonly<{ issuer: string; tenant: string }>,
	later: readonly EventInput[] = [],
) {
	const store = createRuntimeLocalEventStore({
		dataDir: join(directory, "home", "runtime"),
	});
	const tenant = "acme";
	const type =
		identity === undefined
			? CLOUD_EVENTS.DeploymentImported
			: CLOUD_EVENTS.DeploymentRequested;
	await store.append(
		`deployment:${project}`,
		[
			{ type, data: { deploymentId: project, tenant, identity, config: {} } },
			...later,
		],
		{ expectedSeq: 0, tenant, actor: { kind: "user", id } },
	);
	store.close();
}

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-console-host-"));
	issuer = await openOidcIssuer(["ada", "bo", "cy", "mallory", "olive"]);
	origin = `http://localhost:${await freePort()}`;
	configPath = join(directory, "console.json");
	const name = (person: string) => `${new URL(issuer.origin).host}/${person}`;
	const base = {
		v: 1,
		origin,
		signIn: [
			{
				name: "work",
				kind: "oidc",
				issuer: issuer.origin,
				clientId: CLIENT_ID,
			},
		],
		people: ["ada", "bo", "olive"].map((person) => ({
			principal: name(person),
			tenant: person === "olive" ? "yard-operators" : "acme",
		})),
		operatorTenant: "yard-operators",
		claims: [
			{ issuer: issuer.origin, claim: "sub", equals: "cy", tenant: "globex" },
		],
	};
	writeConfig = (path, extra = {}) =>
		writeFile(path, JSON.stringify({ ...base, ...extra }));
	await writeConfig(configPath);
	const identity = { issuer: issuer.origin, tenant: "acme" };
	await recordDeployment("shop", "user:ada", identity);
	await recordDeployment("journal", "user:ada", identity);
	await recordDeployment("blog", "user:cy", identity);
	await recordDeployment("wiki", "user:ada", {
		...identity,
		issuer: "https://other.example",
	});
	await recordDeployment("imported", "user:ada");
	await recordDeployment("handed", "user:ada", identity, [
		{
			type: CLOUD_EVENTS.ResourceProvisioned,
			data: {
				deploymentId: "handed",
				tenant: "acme",
				resourceId: "before-handover",
			},
		},
	]);
	const audited = { deploymentId: "audited", tenant: "acme" };
	await recordDeployment(
		"audited",
		"user:ada",
		identity,
		["orders", TOKEN].map((resourceId) => ({
			type: CLOUD_EVENTS.ResourceProvisioned,
			data: { ...audited, resourceId, outputs: { password: PLAIN } },
		})),
	);
	host = await start();
}, 90_000);

afterAll(async () => {
	await host?.stop();
	await issuer?.close();
	await rm(directory, { recursive: true, force: true });
});

async function openPages() {
	const browser = await launch();
	return async (person: string, width: number) => {
		const context = await browser.newContext({
			ignoreHTTPSErrors: true,
			viewport: { width, height: 800 },
		});
		const page = await context.newPage();
		const reach = async (name: string) => {
			for (let step = 0; step < 40; step++) {
				await page.keyboard.press("Tab");
				const label = await page.evaluate(() => {
					const focused = document.activeElement;
					const text =
						focused instanceof HTMLInputElement ||
						focused instanceof HTMLSelectElement
							? focused.labels?.[0]?.firstChild?.textContent
							: (focused?.getAttribute("aria-label") ?? focused?.textContent);
					return text?.trim();
				});
				if (label === name) return;
			}
			throw new Error(`Keyboard focus never reached ${name}`);
		};
		const follow = async (name: string) => {
			await reach(name);
			await page.keyboard.press("Enter");
		};
		const heading = async (name: string) => {
			await page.getByRole("heading", { name, level: 1 }).waitFor();
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
			).toBeLessThanOrEqual(width);
		};
		await page.goto(`${origin}/console`);
		await follow("Continue with work");
		await page.waitForURL(/\/authorize\?/u);
		await follow(person);
		await heading("Organizations");
		return { page, reach, follow, heading };
	};
}

describe("the hosted console in the built hobo command", () => {
	it("keeps two tenants apart and keeps their data over a restart", async () => {
		const ada = await signIn("ada");
		const created = await ada.post(LIST, { name: "Acme Shipping" });
		const path = created.headers.get("location") ?? "";
		expect(path).toMatch(/^\/console\/organizations\/[a-f0-9-]{36}$/u);
		await ada.post(`${path}/workspaces`, { name: "Production" });
		const workspace =
			/href="([^"]+\/workspaces\/[^"]+)"/u.exec(
				await (await ada.visit(path)).text(),
			)?.[1] ?? "";
		const assigned = [];
		for (const project of ["shop", "blog", "wiki", "imported", "missing"])
			assigned.push(
				(await ada.post(`${workspace}/projects`, { project })).status,
			);
		expect(assigned).toEqual([303, 409, 409, 409, 409]);

		const cy = await signIn("cy");
		expect(await (await cy.visit(LIST)).text()).not.toContain("Acme");
		const refused = [
			await cy.visit(path),
			await cy.visit(workspace),
			await cy.post(`${path}/rename`, { name: "Mine" }),
			await cy.post(`${workspace}/projects/remove`, { project: "shop" }),
		];
		expect(refused.map(({ status }) => status)).toEqual([404, 404, 404, 404]);

		const deployed = await (await ada.visit("/console/deployments")).text();
		expect(deployed).toContain('<a href="/console/deployments/shop">shop</a>');
		expect(deployed).toContain("Requested · ");
		expect(deployed).not.toContain("blog");
		const shop = await ada.visit("/console/deployments/shop");
		expect(shop.status).toBe(200);
		expect(await shop.text()).toContain("No resources are recorded");
		for (const [visitor, project] of [
			[ada, "blog"],
			[cy, "shop"],
		] as const)
			expect(
				(await visitor.visit(`/console/deployments/${project}`)).status,
			).toBe(404);

		await host.stop();
		host = await start();
		expect((await ada.visit(path)).headers.get("location")).toBe(
			"/console/sign-in",
		);
		const back = await signIn("ada");
		expect(await (await back.visit(path)).text()).toContain("Acme Shipping");
		expect(await (await back.visit(workspace)).text()).toContain("shop");

		expect((await back.visit("/console/deployments/shop")).status).toBe(200);
		const store = createRuntimeLocalEventStore({
			dataDir: join(directory, "home", "runtime"),
		});
		await store.append(
			"deployment:shop",
			[
				{
					type: CLOUD_EVENTS.DeploymentClaimed,
					data: {
						deploymentId: "shop",
						newOwner: { kind: "user", id: "user:bo" },
						accepted: true,
						identity: { issuer: issuer.origin, tenant: "acme" },
					},
				},
			],
			{
				expectedSeq: 1,
				tenant: "acme",
				actor: { kind: "user", id: "user:bo" },
			},
		);
		for (const path of ["/console/deployments", "/console/deployments/shop"]) {
			const page = await (await back.visit(path)).text();
			expect(page).toContain("Missing");
			expect(page).not.toContain("Requested");
		}

		await store.append(
			"deployment:shop",
			[
				{
					type: CLOUD_EVENTS.DeploymentClaimed,
					data: {
						deploymentId: "blog",
						newOwner: { kind: "user", id: "user:ada" },
						accepted: true,
						identity: { issuer: issuer.origin, tenant: "acme" },
					},
				},
			],
			{
				expectedSeq: 2,
				tenant: "acme",
				actor: { kind: "user", id: "user:ada" },
			},
		);
		store.close();
		const listed = await back.visit("/console/deployments");
		expect(await listed.text()).toContain("Unavailable");
	}, 60_000);

	it("serves both tenants by keyboard, wide and narrow", async () => {
		const browser = await launch();
		const enter = async (person: string, width: number) => {
			const context = await browser.newContext({
				ignoreHTTPSErrors: true,
				viewport: { width, height: 800 },
			});
			const page = await context.newPage();
			const follow = async (name: string) => {
				for (let step = 0; step < 30; step++) {
					await page.keyboard.press("Tab");
					const focused = page.locator(":focus");
					if ((await focused.count()) === 0) continue;
					if ((await focused.textContent())?.trim() !== name) continue;
					return page.keyboard.press("Enter");
				}
				throw new Error(`Keyboard focus never reached ${name}`);
			};
			await page.goto(`${origin}/console`);
			await follow("Continue with work");
			await page.waitForURL(/\/authorize\?/u);
			await follow(person);
			await page.getByRole("heading", { name: "Organizations" }).waitFor();
			const name = `${person} ${width}`;
			await page.getByLabel("Organization name").focus();
			await page.keyboard.type(name);
			await page.keyboard.press("Enter");
			await page.getByRole("heading", { name, level: 1 }).waitFor();
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
			).toBeLessThanOrEqual(width);
			return { page, context };
		};
		const ada = await enter("ada", 1280);
		const cy = await enter("cy", 320);
		const path = ada.page.url();
		expect((await ada.context.request.get(path)).status()).toBe(200);
		const direct = await cy.context.request.get(path);
		expect(direct.status()).toBe(404);
		expect(await direct.text()).not.toContain("ada 1280");
		await cy.page.goto(path);
		await cy.page.getByRole("heading", { name: "Not found" }).waitFor();
		await cy.page.goto(`${origin}${LIST}`);
		expect(await cy.page.locator("main li a").allTextContents()).toEqual([
			"cy 320",
		]);
	}, 60_000);

	it("shows an owner who did what, by keyboard, wide and narrow", async () => {
		const ada = await signIn("ada");
		const created = await ada.post(LIST, { name: "Audited" });
		const path = created.headers.get("location") ?? "";
		await ada.post(`${path}/workspaces`, { name: "Production" });
		const workspace =
			/href="([^"]+\/workspaces\/[^"]+)"/u.exec(
				await (await ada.visit(path)).text(),
			)?.[1] ?? "";
		const added = await ada.post(`${workspace}/projects`, {
			project: "audited",
		});
		expect(added.status).toBe(303);
		const audit = `${AUDIT}?organization=${path.split("/").at(-1)}`;

		const cy = await signIn("cy");
		const foreign = await cy.visit(audit);
		expect(foreign.status).toBe(404);
		expect(await foreign.text()).not.toContain("orders");
		const signedOut = await fetch(new URL(audit, origin), {
			redirect: "manual",
		});
		expect(signedOut.headers.get("location")).toBe("/console/sign-in");
		const whole = await (await ada.visit(audit)).text();
		expect(whole).toContain("orders");
		for (const secret of [PLAIN, TOKEN]) {
			expect(whole).not.toContain(secret);
			const search = await ada.visit(`${audit}&resource=${secret}`);
			expect(await search.text()).toContain("No events match this search.");
		}

		const enter = await openPages();
		for (const width of [1280, 320]) {
			const { page, reach, follow, heading } = await enter("ada", width);
			await follow("Audit");
			await heading("Audit");
			await reach("Organization");
			await page.keyboard.type("Audited");
			await reach("Resource or project");
			await page.keyboard.type("orders");
			await page.keyboard.press("Enter");
			await page.waitForURL(/[?&]resource=orders(?:&|$)/u);
			await heading("Audit");
			const found = page
				.getByRole("listitem")
				.filter({ has: page.locator("h3") });
			expect(await found.count()).toBe(1);
			expect(await found.textContent()).toContain("orders");
			expect(await found.textContent()).toContain("ada");
		}

		const invited = await ada.post(`${path}/members/invitations`, {
			role: "viewer",
		});
		const code =
			/<code[^>]*>([^<]+)<\/code>/u.exec(await invited.text())?.[1] ?? "";
		const bo = await signIn("bo");
		expect((await bo.post(`${LIST}/join`, { code })).status).toBe(303);
		const refused = await bo.visit(audit);
		expect(refused.status).toBe(403);
		expect(await refused.text()).not.toContain("orders");
		const joined = await (await ada.visit(audit)).text();
		expect(joined).toContain("organization.InvitationAccepted");
		expect(joined).not.toContain(code);
	}, 60_000);

	it("hides from an owner what happens after a deployment is handed over", async () => {
		const ada = await signIn("ada");
		const created = await ada.post(LIST, { name: "Handing over" });
		const path = created.headers.get("location") ?? "";
		await ada.post(`${path}/workspaces`, { name: "Production" });
		const workspace =
			/href="([^"]+\/workspaces\/[^"]+)"/u.exec(
				await (await ada.visit(path)).text(),
			)?.[1] ?? "";
		const added = await ada.post(`${workspace}/projects`, {
			project: "handed",
		});
		expect(added.status).toBe(303);
		const audit = `${AUDIT}?organization=${path.split("/").at(-1)}`;
		const shown = async () => (await ada.visit(audit)).text();
		expect(await shown()).toContain("before-handover");

		const store = createRuntimeLocalEventStore({
			dataDir: join(directory, "home", "runtime"),
		});
		const scope = { deploymentId: "handed", tenant: "acme" };
		const bo = { kind: "user", id: "user:bo" } as const;
		await store.append(
			"deployment:handed",
			[
				{
					type: CLOUD_EVENTS.DeploymentClaimed,
					data: {
						...scope,
						newOwner: bo,
						accepted: true,
						identity: { issuer: issuer.origin, tenant: "acme" },
					},
				},
				{
					type: CLOUD_EVENTS.ResourceProvisioned,
					data: { ...scope, resourceId: "after-handover" },
				},
			],
			{ expectedSeq: 2, tenant: "acme", actor: bo },
		);
		await store.append(
			"recovery-evidence:handed",
			[
				{
					type: "recovery.EvidenceRecorded",
					data: { evidence: { resourceId: "evidence-after" } },
				},
			],
			{ expectedSeq: 0, tenant: "acme", actor: bo },
		);
		store.close();
		const after = await shown();
		expect(after).toContain("before-handover");
		for (const hidden of ["after-handover", "evidence-after", "user:bo"])
			expect(after).not.toContain(hidden);
	});

	it("lets an owner hand over membership and take it back", async () => {
		const enter = await openPages();
		const owner = await signIn("ada");
		const created = await owner.post(LIST, { name: "Harbor" });
		const path = created.headers.get("location") ?? "";
		const members = `${path}/members`;
		const [adaName, boName] = ["ada", "bo"].map(
			(person) => `${new URL(issuer.origin).host}/${person}`,
		);

		const ada = await enter("ada", 1280);
		await ada.page.goto(`${origin}${path}`);
		await ada.follow("Manage members");
		await ada.heading("Members");
		await ada.follow("Create invitation code");
		await ada.heading("Invitation code");
		const code = (await ada.page.locator("code").textContent()) ?? "";
		const stranger = await signIn("cy");
		const join = `${LIST}/join`;
		expect((await stranger.post(join, { code })).status).toBe(404);
		expect((await stranger.visit(members)).status).toBe(404);

		const bo = await enter("bo", 320);
		await bo.follow("Join with an invitation code");
		await bo.heading("Join an organization");
		await bo.reach("Invitation code");
		await bo.page.keyboard.type(code);
		await bo.page.keyboard.press("Enter");
		await bo.heading("Harbor");

		const viewer = await signIn("bo");
		const principal = boName ?? "";
		const refused = [
			await viewer.post(`${members}/role`, { principal, role: "owner" }),
			await viewer.post(`${members}/remove`, { principal: adaName ?? "" }),
			await owner.post(`${members}/remove`, { principal: adaName ?? "" }),
		];
		expect(refused.map(({ status }) => status)).toEqual([403, 403, 409]);
		const workspaces = `${path}/workspaces`;
		expect((await viewer.post(workspaces, { name: "Early" })).status).toBe(403);
		await ada.follow("Back to members");
		await ada.heading("Members");
		await ada.reach(`Role of ${principal}`);
		await ada.page.keyboard.type("Op");
		await ada.follow(`Save role of ${principal}`);
		await ada.page.getByText("operator", { exact: true }).waitFor();
		expect((await viewer.post(workspaces, { name: "Docks" })).status).toBe(303);

		await ada.follow(`Remove ${principal}`);
		await ada.follow(`Confirm removal of ${principal}`);
		await ada.page
			.getByRole("heading", { name: principal })
			.waitFor({ state: "detached" });
		expect((await viewer.visit(path)).status).toBe(404);
		expect((await viewer.visit(LIST)).status).toBe(200);
	}, 60_000);

	it("shows every tenant to an operator and hides the admin pages from an owner", async () => {
		const admin = "/console/admin";
		const acme = `${admin}/tenant?id=acme`;
		const ada = await signIn("ada");
		const organization = "Acme Quay";
		const created = await ada.post(LIST, { name: organization });
		expect(created.status).toBe(303);
		for (const path of [admin, acme]) {
			const refused = await ada.visit(path);
			expect(refused.status).toBe(404);
			expect(await refused.text()).not.toContain("globex");
			const visitor = await fetch(new URL(path, origin), {
				redirect: "manual",
			});
			expect(visitor.headers.get("location")).toMatch(/^\/console\/sign-in/u);
		}
		expect(await (await ada.visit(LIST)).text()).not.toContain(admin);

		const browser = await launch();
		for (const width of [1280, 320]) {
			const context = await browser.newContext({
				ignoreHTTPSErrors: true,
				viewport: { width, height: 800 },
			});
			const page = await context.newPage();
			await page.goto(`${origin}/console`);
			await page.getByRole("link", { name: "Continue with work" }).click();
			await page.getByRole("link", { name: "olive", exact: true }).click();
			await page.locator(`a[href="${admin}"]`).first().focus();
			await page.keyboard.press("Enter");
			await page.waitForURL(`${origin}${admin}`);
			const overview = await page.locator("main").textContent();
			expect(overview).toContain("acme");
			expect(overview).not.toContain("hobo-dev");
			expect(overview).not.toContain(organization);
			await page.locator(`main a[href="${acme}"]`).first().focus();
			await page.keyboard.press("Enter");
			await page.waitForURL(`${origin}${acme}`);
			const tenant = await page.locator("main").textContent();
			for (const project of ["shop", "blog", "wiki"])
				expect(tenant).toContain(project);
			expect(tenant).not.toContain(organization);
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
			).toBeLessThanOrEqual(width);
			await context.close();
		}
	}, 60_000);

	it("lets an owner approve and refuse a capability by keyboard", async () => {
		const reviews = "/console/capabilities";
		const ada = await signIn("ada");
		const created = await ada.post(LIST, { name: "Acme Reviews" });
		const organization =
			created.headers.get("location")?.split("/").at(-1) ?? "";
		const store = createRuntimeLocalEventStore({
			dataDir: join(directory, "home", "console"),
		});
		onTestFinished(() => store.close());
		const invited = await ada.post(
			`${LIST}/${organization}/members/invitations`,
			{
				role: "operator",
			},
		);
		const code = /<code>([^<]+)<\/code>/u.exec(await invited.text())?.[1] ?? "";
		const operator = await signIn("bo");
		expect((await operator.post(`${LIST}/join`, { code })).status).toBe(303);
		const planned = async (feature: string) => {
			const registry = createEventBackedRegistry({
				store,
				streamId: capabilityRegistryStream("acme", organization),
			});
			await registry.refresh();
			const outcome = matchResource(
				{
					name: "worker",
					port: "compute",
					require: [feature],
					prefer: [],
					negotiation: "require",
					deps: [],
					objective: "min-cost",
				},
				registry,
			);
			return outcome.ok
				? outcome.decision.providerId
				: outcome.remediation.code;
		};
		const manifest = (provider: string, feature: string) => `
schema: hobo.provider-manifest/v1
provider: { id: ${provider}, displayName: ${provider} }
capabilities:
  regions: [eu-west]
  mappings:
    - { id: compute, port: compute, features: [${feature}], providerService: vm }
`;
		const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
		const browser = await chromium.launch(
			executablePath ? { executablePath } : {},
		);
		onTestFinished(() => browser.close());
		const enter = async (person: string, width: number) => {
			const context = await browser.newContext({
				ignoreHTTPSErrors: true,
				viewport: { width, height: 800 },
			});
			const page = await context.newPage();
			const reach = async (target: Locator) => {
				for (let step = 0; step < 40; step++) {
					await page.keyboard.press("Tab");
					if (await target.evaluate((node) => node.matches(":focus"))) return;
				}
				throw new Error(`Keyboard focus never reached ${target}`);
			};
			const press = async (role: "link" | "button", name: string) => {
				await reach(page.getByRole(role, { name, exact: true }));
				await page.keyboard.press("Enter");
			};
			await page.goto(`${origin}${reviews}`);
			await press("link", "Continue with work");
			await page.waitForURL(/\/authorize\?/u);
			await press("link", person);
			await press("link", "Capabilities");
			await page.getByRole("heading", { name: "Capabilities" }).waitFor();
			await press("link", "Acme Reviews");
			await page.getByRole("heading", { name: "Requests" }).waitFor();
			return {
				page,
				async request(provider: string, feature: string) {
					await page.goto(`${origin}${reviews}/${organization}`);
					await reach(page.getByLabel("Provider manifest"));
					await page.keyboard.insertText(manifest(provider, feature));
					await press("button", "Request a review");
				},
				async decide(provider: string, label: string, state: string) {
					await page.goto(
						`${origin}${reviews}/${organization}/capability?id=${provider}`,
					);
					await reach(page.getByLabel(label));
					await page.keyboard.type("Checked the terms");
					await page.keyboard.press("Enter");
					await page.getByText(state, { exact: true }).first().waitFor();
					expect(
						await page.evaluate(() => document.documentElement.scrollWidth),
					).toBeLessThanOrEqual(width);
				},
			};
		};
		const bo = await enter("bo", 1280);
		for (const [provider, feature] of [
			["good-cloud", "gpu"],
			["bad-cloud", "tpu"],
		] as const) {
			await bo.request(provider, feature);
			await bo.page.getByRole("heading", { name: provider }).waitFor();
			expect(await bo.page.getByLabel("Reason to approve").count()).toBe(0);
		}

		const owner = await enter("ada", 320);
		await owner.decide("good-cloud", "Reason to approve", "Approved");
		await owner.decide("bad-cloud", "Reason to refuse", "Refused");
		expect(await planned("gpu")).toBe("good-cloud");
		expect(await planned("tpu")).not.toBe("bad-cloud");

		const cy = await signIn("cy");
		const page = `${reviews}/${organization}/capability?id=good-cloud`;
		expect((await cy.visit(page)).status).toBe(404);
		const version =
			/name="version" value="([^"]+)"/u.exec(
				await (await ada.visit(page)).text(),
			)?.[1] ?? "";
		expect(version).not.toBe("");
		const decision = { id: "good-cloud", version, reason: "Not mine" };
		for (const action of ["approve", "reject"])
			expect(
				(
					await cy.post(
						`${reviews}/${organization}/capability/${action}`,
						decision,
					)
				).status,
			).toBe(404);

		await host.stop();
		host = await start();
		const back = await signIn("ada");
		expect(await (await back.visit(page)).text()).toContain("Approved");
	}, 90_000);

	it("applies a decision made in the browser to the next hobo plan", async () => {
		const project = join(directory, "storefront");
		await mkdir(project);
		await writeFile(
			join(project, "hobo.bindle.json"),
			JSON.stringify({
				schema: "hobo.manifest/v1",
				componentHost: { kind: "wasmtime", version: "1.0.0" },
				resources: { orders: { type: "data.v1", port: "kv" } },
			}),
		);
		const identity = { issuer: issuer.origin, tenant: "acme" };
		await persistSession(project, {
			tenant: "acme",
			principal: { kind: "user", id: "user:ada" },
			token: "session",
			issuedAt: new Date().toISOString(),
			issuer: issuer.origin,
		});
		const id = deploymentIdFor(project);
		await recordDeployment(id, "user:ada", identity);
		const plan = async () => {
			const running = await hobo(project, "plan", "--json");
			await running.ended;
			return running.output();
		};

		const ada = await signIn("ada");
		const created = await ada.post(LIST, { name: "Storefront" });
		const path = created.headers.get("location") ?? "";
		await ada.post(`${path}/workspaces`, { name: "Production" });
		const workspace =
			/href="([^"]+\/workspaces\/[^"]+)"/u.exec(
				await (await ada.visit(path)).text(),
			)?.[1] ?? "";
		expect(
			(await ada.post(`${workspace}/projects`, { project: id })).status,
		).toBe(303);
		expect(await plan()).toContain("hobo plan ok");

		const browser = await launch();
		const page = await browser.newPage({ ignoreHTTPSErrors: true });
		await page.goto(`${origin}/console`);
		await page.getByText("Continue with work").click();
		await page.getByRole("link", { name: "ada" }).click();
		await page.getByRole("link", { name: "Catalogs" }).click();
		await page.getByRole("link", { name: "Storefront" }).click();
		for (const provider of ["netlify", "vercel", "hobo-application"])
			await page.getByRole("link", { name: provider, exact: true }).waitFor();
		const catalog = new URL(page.url()).pathname;
		expect(
			await page.getByRole("link", { name: "@hobo/cloud-cloudflare" }).count(),
		).toBe(0);
		await page.getByRole("link", { name: "cloudflare", exact: true }).click();
		const decide = async (decision: string, reason: string) => {
			await page.getByLabel("Decision").selectOption({ label: decision });
			await page.getByLabel("Reason").fill(reason);
			await page.getByRole("button", { name: "Save decision" }).click();
			await page.locator("strong", { hasText: decision }).waitFor();
		};
		await decide("Not allowed", "No contract");
		expect(await plan()).toContain(
			"Storefront does not allow @hobo/cloud-cloudflare: No contract.",
		);
		await decide("Allowed", "");
		expect(await plan()).toContain("hobo plan ok");

		const cy = await signIn("cy");
		expect((await cy.visit(catalog)).status).toBe(404);
		expect(
			(await cy.post(`${catalog}/undecided`, { state: "blocked" })).status,
		).toBe(404);
	}, 90_000);

	it("plans on an added provider only while its version is approved", async () => {
		const project = join(directory, "racks");
		await mkdir(project);
		await writeFile(
			join(project, "hobo.bindle.json"),
			JSON.stringify({
				schema: "hobo.manifest/v1",
				componentHost: { kind: "wasmtime", version: "1.0.0" },
				resources: { index: { type: "data.v1", port: "search" } },
			}),
		);
		const identity = { issuer: issuer.origin, tenant: "acme" };
		await persistSession(project, {
			tenant: "acme",
			principal: { kind: "user", id: "user:ada" },
			token: "session",
			issuedAt: new Date().toISOString(),
			issuer: issuer.origin,
		});
		const id = deploymentIdFor(project);
		await recordDeployment(id, "user:ada", identity);
		const command = async (...args: string[]) => {
			const running = await hobo(project, ...args, "--json");
			await running.ended;
			return running.output();
		};
		const add = async (features: string) => {
			await writeFile(
				join(project, "racks.yaml"),
				`schema: hobo.provider-manifest/v1
provider: { id: racks, displayName: Racks }
terms: { url: "https://racks.example.com/terms", reviewedOn: "2026-12-01" }
capabilities:
  regions: [eu]
  mappings:
    - { id: search/racks, port: search, resourceClass: search, providerService: racks.search, features: [${features}] }
`,
			);
			return command("registry", "add", "racks.yaml");
		};
		const planned = async () => {
			const cli = await command("plan");
			const mcp = await mcpPlan(project);
			return { cli, mcp };
		};
		const refused = async (reason: string) => {
			const { cli, mcp } = await planned();
			expect(cli).toContain(reason);
			expect(mcp).toContain(reason);
		};
		const allowed = async () => {
			const { cli, mcp } = await planned();
			expect(cli).toContain("hobo plan ok");
			expect(mcp).toContain("hobo plan ok");
		};
		await add("fulltext");
		await add("fulltext");
		await allowed();

		const ada = await signIn("ada");
		const created = await ada.post(LIST, { name: "Racks Users" });
		const path = created.headers.get("location") ?? "";
		const organization = path.split("/").at(-1) ?? "";
		await ada.post(`${path}/workspaces`, { name: "Production" });
		const workspace =
			/href="([^"]+\/workspaces\/[^"]+)"/u.exec(
				await (await ada.visit(path)).text(),
			)?.[1] ?? "";
		await ada.post(`${workspace}/projects`, { project: id });
		await refused("Racks Users has not reviewed racks");

		const invited = await ada.post(`${path}/members/invitations`, {
			role: "operator",
		});
		const code = /<code>([^<]+)<\/code>/u.exec(await invited.text())?.[1] ?? "";
		const bo = await signIn("bo");
		await bo.post(`${LIST}/join`, { code });
		const queue = `/console/capabilities/${organization}`;
		const request = async () => {
			const page = await (await bo.visit(queue)).text();
			const version = /name="version" value="([^"]+)"/u.exec(page)?.[1] ?? "";
			expect(version).toMatch(/^sha256:/u);
			await bo.post(queue, { provider: "racks", version });
			return version;
		};
		const browser = await launch();
		const page = await browser.newPage({ ignoreHTTPSErrors: true });
		await page.goto(`${origin}/console`);
		await page.getByText("Continue with work").click();
		await page.getByRole("link", { name: "ada" }).click();
		await page.waitForURL(`${origin}/console**`);
		const decide = async (label: string, reason: string, button: string) => {
			await page.goto(`${origin}${queue}/capability?id=racks`);
			await page.getByLabel(label).fill(reason);
			await page.getByRole("button", { name: button }).click();
			await page.getByText(`Reason: ${reason}`).first().waitFor();
		};
		const version = await request();
		await refused(`Racks Users has not decided on racks version ${version}`);
		await decide("Reason to approve", "Good terms", "Approve this version");
		await allowed();
		await decide(
			"Reason to withdraw",
			"Contract ended",
			"Withdraw the approval",
		);
		await refused(
			`Racks Users withdrew its approval of racks version ${version}: Contract ended.`,
		);
		expect(await request()).toBe(version);
		await decide("Reason to refuse", "Too expensive", "Refuse this version");
		await refused(
			`Racks Users does not allow racks version ${version}: Too expensive.`,
		);
		await request();
		await decide("Reason to approve", "Cheaper now", "Approve this version");
		await allowed();

		await add("fulltext, vectors");
		await refused("so this one needs a new review");
		expect(await request()).not.toBe(version);
		await decide("Reason to approve", "Same terms", "Approve this version");
		await allowed();

		await command("add", "aws");
		const listing = await (await bo.visit(queue)).text();
		expect(listing).toContain("@hobo/cloud-aws");
		const awsVersion = /name="version" value="([^"]+)"/u.exec(listing)?.[1];
		const opened = await bo.post(queue, {
			provider: "@hobo/cloud-aws",
			version: awsVersion ?? "",
		});
		await page.goto(`${origin}${opened.headers.get("location")}`);
		await page.getByLabel("Reason to approve").fill("Known vendor");
		await page.getByRole("button", { name: "Approve this version" }).click();
		await page.getByText("Reason: Known vendor").first().waitFor();
	}, 180_000);

	it("keeps a project whose resources it cannot destroy", async () => {
		const PROJECTS = "/console/projects";
		const ada = await signIn("ada");
		const created = await ada.post(LIST, { name: "Projects" });
		const path = created.headers.get("location") ?? "";
		await ada.post(`${path}/workspaces`, { name: "Production" });
		const workspace =
			/href="[^"]+\/workspaces\/([^"]+)"/u.exec(
				await (await ada.visit(path)).text(),
			)?.[1] ?? "";
		const organization = path.split("/").at(-1) ?? "";
		const status = async (project: string) => {
			const at = `${PROJECTS}/${organization}/${project}`;
			await ada.post(PROJECTS, {
				workspace: `${organization}/${workspace}`,
				project,
				name: project,
			});
			const review = await (await ada.visit(`${at}/delete`)).text();
			const deleted = await ada.post(`${at}/delete`, {
				confirm: project,
				shown: /name="shown" value="([^"]+)"/u.exec(review)?.[1] ?? "",
			});
			let page = "";
			await vi.waitFor(async () => {
				page = await (await ada.visit(at)).text();
				expect(page).not.toContain(">Deleting<");
			});
			return [
				deleted.status,
				/<h2 id="status">([^<]+)/u.exec(page)?.[1],
				page.includes("does not list what the deployment runs"),
			];
		};
		expect(await status("draft")).toEqual([303, "Deleted", false]);
		expect(await status("journal")).toEqual([303, "Deletion failed", true]);
		const cy = await signIn("cy");
		const answers = [
			await cy.visit(`${PROJECTS}/${organization}/journal`),
			await cy.post(`${PROJECTS}/${organization}/journal/delete`, {
				confirm: "journal",
			}),
		];
		expect(answers.map(({ status: code }) => code)).toEqual([404, 404]);
	}, 60_000);

	it("refuses a person no directory entry places in a tenant", async () => {
		const { answer, visit } = await signIn("mallory");
		expect(answer.status).toBe(403);
		expect((await visit(LIST)).status).toBe(303);
	});

	it("shows the configured registry's entries and keeps a private one inside its organization", async () => {
		const ada = await signIn("ada");
		const created = await ada.post(LIST, { name: "Acme Tools" });
		const organization = (created.headers.get("location") ?? "").slice(
			`${LIST}/`.length,
		);
		const market = await openMarketplaceRegistry("acme", organization);
		onTestFinished(() => {
			market.close();
		});
		const trustPath = join(directory, "trust.json");
		await writeFile(trustPath, JSON.stringify(market.trust));
		await writeConfig(configPath, {
			marketplace: { registry: market.registry, trust: "trust.json" },
		});
		await host.stop();
		host = await start();

		const read = async (person: string, path = "") => {
			const { visit } = await signIn(person);
			const answer = await visit(`/console/marketplace${path}`);
			return { status: answer.status, text: await answer.text() };
		};
		const inside = "/inside/house-queue/1.0.0";
		const own = await read("ada");
		expect(own.text).toContain("Tool Makers");
		expect(own.text).toContain("house-queue");
		expect((await read("ada", inside)).status).toBe(200);
		const colleague = await read("bo");
		expect(colleague.text).toContain("kv-cache");
		expect(colleague.text).not.toContain("house-queue");
		expect((await read("bo", inside)).status).toBe(404);
		const other = await read("cy");
		expect(other.text).toContain("kv-cache");
		expect(other.text).not.toContain("house-queue");
		expect((await read("cy", inside)).status).toBe(404);
		expect((await read("cy", "/tools/kv-cache/1.0.0")).text).toContain(
			"Preview only",
		);
		const tampered = await read("cy", "/tools/tampered/1.0.0");
		expect(tampered.text).toContain("Refused");
		expect(tampered.text).not.toContain("Original text");

		market.state.answer = "\u001b[2J\nforged line";
		expect((await read("cy")).status).toBe(503);
		expect(host.output()).toContain("forged");
		expect(host.output()).not.toContain("\u001b[2J");
		expect(host.output()).not.toContain("\nforged");

		market.state.online = false;
		expect((await read("cy")).status).toBe(503);
		expect(host.output()).toContain("the registry answered HTTP 503");

		const [publisher] = market.trust.publishers;
		for (const [trust, reason] of [
			[{ publishers: "everyone" }, "does not have the expected fields"],
			[
				{ ...market.trust, publishers: [publisher, publisher] },
				"names two publishers with one id",
			],
		] as const) {
			await writeFile(trustPath, JSON.stringify(trust));
			const refused = await run("--once");
			expect((await refused.ended)[0]).not.toBe(0);
			expect(refused.output()).toContain(reason);
		}

		const held = configPath;
		configPath = join(directory, "bad-registry.json");
		for (const registry of ["http://localhost:99999", "http://localhost:80"]) {
			await writeConfig(configPath, {
				marketplace: { registry, trust: "trust.json" },
			});
			const unaddressed = await run("--once");
			expect((await unaddressed.ended)[0]).not.toBe(0);
			expect(unaddressed.output()).toContain("not a usable registry address");
		}
		configPath = held;
	}, 90_000);

	it("shows what each of a member's organizations decided about an entry's provider", async () => {
		const market = await openMarketplaceRegistry("acme", "none");
		onTestFinished(() => {
			market.close();
		});
		await writeFile(
			join(directory, "trust.json"),
			JSON.stringify(market.trust),
		);
		await writeConfig(configPath, {
			marketplace: { registry: market.registry, trust: "trust.json" },
		});
		await host.stop();
		host = await start();

		const browser = await launch();
		const page = await browser.newPage({ ignoreHTTPSErrors: true });
		await page.goto(`${origin}/console`);
		await page.getByRole("link", { name: "Continue with work" }).click();
		await page.getByRole("link", { name: "ada" }).click();
		await page.getByRole("heading", { name: "Organizations" }).waitFor();
		const ids = new Map<string, string>();
		for (const name of ["Careful Org", "Open Org", "Silent Org"]) {
			await page.goto(origin + LIST);
			await page.getByLabel("Organization name").fill(name);
			await page.keyboard.press("Enter");
			await page.getByRole("heading", { name, level: 1 }).waitFor();
			ids.set(name, page.url().split("/").pop() ?? "");
		}
		const decide = async (
			name: string,
			decision: string,
			reason: string,
			provider = "netlify",
		) => {
			await page.goto(`${origin}/console/catalogs`);
			await page.getByRole("link", { name }).click();
			await page.getByRole("link", { name: provider, exact: true }).click();
			await page.getByLabel("Decision").selectOption({ label: decision });
			await page.getByLabel("Reason").fill(reason);
			await page.getByRole("button", { name: "Save decision" }).click();
			await page.locator("strong", { hasText: decision }).waitFor();
		};
		await decide("Careful Org", "Not allowed", "No contract with them");
		await decide("Open Org", "Allowed", "");

		const entry = "/console/marketplace/tools/site-host/1.0.0";
		await page.setViewportSize({ width: 320, height: 640 });
		await page.goto(`${origin}/console/marketplace`);
		await page.getByRole("link", { name: "site-host" }).focus();
		await page.keyboard.press("Enter");
		await page.getByRole("heading", { name: "Your organizations" }).waitFor();
		expect(new URL(page.url()).pathname).toBe(entry);
		const text = (await page.locator("main").textContent()) ?? "";
		expect(text).toContain("have not decided on this entry itself");
		expect(text).toMatch(
			/Careful Org\s*Provider not allowed\..*No contract with them/su,
		);
		expect(text).toMatch(/Open Org\s*Provider allowed\./u);
		expect(text).toMatch(/Silent Org\s*Provider not decided\./u);
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth - window.innerWidth,
			),
		).toBeLessThanOrEqual(0);

		await decide("Open Org", "Not allowed", "Leaving them", "cloudflare");
		await page.goto(`${origin}/console/marketplace/tools/kv-cache/1.0.0`);
		const cached = (await page.locator("main").textContent()) ?? "";
		expect(cached).toContain("it runs on @hobo/cloud-cloudflare");
		expect(cached).toMatch(
			/Open Org\s*Provider not allowed\. Open Org does not allow @hobo\/cloud-cloudflare: Leaving them/u,
		);
		expect(cached).toMatch(/Careful Org\s*Provider not decided\./u);

		const cy = await (await (await signIn("cy")).visit(entry)).text();
		expect(cy).toContain("Your organizations");
		for (const [name, id] of ids) {
			expect(cy).not.toContain(name);
			expect(cy).not.toContain(id);
		}
	}, 90_000);

	it("does not start with a client secret written into the file", async () => {
		const held = configPath;
		configPath = join(directory, "inline-secret.json");
		await writeFile(
			configPath,
			JSON.stringify({
				v: 1,
				origin,
				signIn: [
					{
						name: "work",
						kind: "oidc",
						issuer: issuer.origin,
						clientId: CLIENT_ID,
						clientSecret: "written-here",
					},
				],
			}),
		);
		const refused = await run("--once");
		configPath = held;
		expect((await refused.ended)[0]).not.toBe(0);
		expect(refused.output()).toContain("does not have the expected fields");
		expect(refused.output()).not.toContain("written-here");
	}, 60_000);
});
