import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLOUD_EVENTS } from "@hobo/control-plane";
import type { EventInput } from "@hobo/core";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { chromium } from "playwright";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { CLIENT_ID, openOidcIssuer } from "./support/oidc-issuer.js";

const HOBO = fileURLToPath(new URL("../dist/bin/hobo.js", import.meta.url));
const LIST = "/console/organizations";
const AUDIT = "/console/audit";
const PLAIN = "correct-horse-battery";
const TOKEN = `ghp_${"a1B2".repeat(9)}`;

let directory: string;
let origin: string;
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

async function run(...extra: readonly string[]) {
	const child: ChildProcess = spawn(
		process.execPath,
		[HOBO, "serve", "console", "--config", configPath, ...extra],
		{
			cwd: directory,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: directory,
				HOBO_HOME: join(directory, "home"),
				NODE_EXTRA_CA_CERTS: issuer.certificatePath,
				NODE_NO_WARNINGS: "1",
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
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
		[{ type, data: { deploymentId: project, tenant, identity } }, ...later],
		{ expectedSeq: 0, tenant, actor: { kind: "user", id } },
	);
	store.close();
}

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-console-host-"));
	issuer = await openOidcIssuer(["ada", "cy", "mallory"]);
	origin = `http://localhost:${await freePort()}`;
	configPath = join(directory, "console.json");
	const name = (person: string) => `${new URL(issuer.origin).host}/${person}`;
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
				},
			],
			people: [{ principal: name("ada"), tenant: "acme" }],
			claims: [
				{ issuer: issuer.origin, claim: "sub", equals: "cy", tenant: "globex" },
			],
		}),
	);
	const identity = { issuer: issuer.origin, tenant: "acme" };
	await recordDeployment("shop", "user:ada", identity);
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

		await host.stop();
		host = await start();
		expect((await ada.visit(path)).headers.get("location")).toBe(
			"/console/sign-in",
		);
		const back = await signIn("ada");
		expect(await (await back.visit(path)).text()).toContain("Acme Shipping");
		expect(await (await back.visit(workspace)).text()).toContain("shop");
	}, 60_000);

	it("serves both tenants by keyboard, wide and narrow", async () => {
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

		const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
		const browser = await chromium.launch(
			executablePath ? { executablePath } : {},
		);
		onTestFinished(() => browser.close());
		for (const width of [1280, 320]) {
			const context = await browser.newContext({
				ignoreHTTPSErrors: true,
				viewport: { width, height: 800 },
			});
			const page = await context.newPage();
			const reach = async (name: string) => {
				const named = { name, exact: true };
				const target = page
					.getByRole("link", named)
					.or(page.getByRole("button", named))
					.or(page.getByRole("combobox", named))
					.or(page.getByRole("textbox", named));
				await target.waitFor();
				for (let step = 0; step < 30; step++) {
					await page.keyboard.press("Tab");
					if (await target.evaluate((node) => node === document.activeElement))
						return;
				}
				throw new Error(`Keyboard focus never reached ${name}`);
			};
			await page.goto(`${origin}/console`);
			await reach("Continue with work");
			await page.keyboard.press("Enter");
			await page.waitForURL(/\/authorize\?/u);
			await reach("ada");
			await page.keyboard.press("Enter");
			await page.getByRole("heading", { name: "Organizations" }).waitFor();
			await reach("Audit");
			await page.keyboard.press("Enter");
			await page.getByRole("heading", { name: "Audit", level: 1 }).waitFor();
			await reach("Organization");
			await page.keyboard.type("Audited");
			await reach("Resource or project");
			await page.keyboard.type("orders");
			await page.keyboard.press("Enter");
			await page.getByText("orders", { exact: true }).waitFor();
			const found = page
				.getByRole("listitem")
				.filter({ has: page.locator("h3") });
			expect(await found.count()).toBe(1);
			expect(await found.textContent()).toContain("ada");
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
			).toBeLessThanOrEqual(width);
			await context.close();
		}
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

	it("refuses a person no directory entry places in a tenant", async () => {
		const { answer, visit } = await signIn("mallory");
		expect(answer.status).toBe(403);
		expect((await visit(LIST)).status).toBe(303);
	});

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
