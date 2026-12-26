import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	IncidentStream,
	type OperationalFact,
} from "@hobo/management/operations";
import { expect, it } from "vitest";
import pact from "../contracts/pacts/control-api-projects.pact.json" with {
	type: "json",
};
import { createControlApiServer } from "../src/index.js";

const scope = { project: "gallery", environment: "prod", tenant: "owner" };
const nodes = ["albums", "web", "worker"];
function release(
	seq: number,
	revision: string,
	imageDigest?: string,
): OperationalFact {
	const deploymentId = `release-${revision}`;
	return {
		...scope,
		kind: "release",
		seq,
		at: seq,
		release: {
			revision,
			deployment: {
				deploymentId,
				decisions: [],
				resources: {},
				status: "deployed",
				bindleHash: revision,
			},
			topology: {
				deploymentId,
				bindleHash: revision,
				nodes: nodes.map((id) => ({
					id,
					kind: "resource",
					label: "CANARY.private",
				})),
				edges: nodes
					.slice(1)
					.map((from) => ({ kind: "binding", from, to: "albums" })),
			},
			services: nodes.map((node) => ({
				node,
				...(imageDigest && { imageDigest }),
				owner: "Studio",
				routes: node === "web" ? ["gallery"] : [],
				storage: node === "albums" ? ["photos"] : [],
			})),
		},
	};
}
const facts: OperationalFact[] = [
	release(1, "v1"),
	release(2, "v2"),
	...nodes.map(
		(node, i): OperationalFact => ({
			...scope,
			seq: i + 3,
			kind: "probe",
			at: i + 3,
			probe: { node, revision: "v2", verified: true, healthy: i !== 0 },
		}),
	),
];
async function requests() {
	const notify = {
		send: async () => ({ status: "rejected", code: "capacity" }) as const,
	};
	const stream = new IncidentStream(scope, notify);
	for (let i = 1; i <= 4; i++)
		await stream.append({
			...scope,
			at: 10 + i,
			request: "CANARY",
			revision: "v2",
			service: "web",
			status: 503,
			durationMs: 67,
			ordinal: i,
		});
	const foreign = new IncidentStream({ ...scope, tenant: "other" }, notify);
	return { stream, foreign };
}

it("joins a fresh deployment to its authorized project and rechecks grants before releasing logs", async () => {
	const { stream, foreign } = await requests();
	const hoboHome = mkdtempSync(join(tmpdir(), "hobo-console-"));
	let owner = true,
		allowed = true,
		withdraw = false,
		now = 60,
		reads = 0;
	let observed = { ...scope, resource: "web" };
	let revision = "v2";
	let inventory = facts;
	let traffic = stream;
	let afterRead: (() => void) | undefined;
	const server = await createControlApiServer({
		hoboHome,
		operations: {
			resolve: async (req) =>
				owner && req.headers.authorization === "owner"
					? async () => ({
							status: "observed",
							scope: observed,
							fact: {
								observedAtMs: 10,
								revision,
								condition: "health-failed",
								rollbackRef: "v1",
								evidenceRef: "probe-1",
							},
						})
					: undefined,
		},
		projects: async (req, project) => {
			if (req.headers.authorization !== "owner" || project !== scope.project)
				return;
			reads++;
			afterRead?.();
			return {
				scope,
				stream: traffic,
				now,
				allowed: () => allowed,
				get facts() {
					if (withdraw) allowed = false;
					return inventory;
				},
			};
		},
	});
	const consoleRead = (authorization = "owner") =>
		fetch(`${server.url}/v1/operations`, {
			method: "POST",
			headers: {
				authorization,
				"content-type": "application/json",
				accept: "text/html",
				"x-hobo-tenant": "other",
			},
			body: '{"intent":"status"}',
		});
	const unavailable = async () => {
		const response = await consoleRead();
		expect(response.status).toBe(200);
		const page = await response.text();
		expect(page).toContain("Project activity unavailable");
		expect(page).not.toMatch(/HTTP 503|albums|CANARY|href=/);
	};
	try {
		const denied = await consoleRead("guest");
		expect(denied.status).toBe(403);
		expect(reads).toBe(0);
		const visible = await consoleRead();
		expect(visible.headers.get("content-security-policy")).toContain(
			"default-src 'none'",
		);
		expect(visible.headers.get("cache-control")).toContain("no-store");
		const page = await visible.text();
		expect(page).toContain(
			'href="/projects/gallery/revisions/v2/services/web"',
		);
		expect(page).toContain('href="/projects/gallery/revisions/v1"');
		expect(page).toContain("Storage · photos");
		expect(page).toContain("dependency failed");
		expect(page).toContain("Alert for web");
		expect(page).toContain("HTTP 503");
		expect(page).not.toContain("CANARY");
		for (const change of [
			{ tenant: "other" },
			{ environment: "other" },
			{ project: "other" },
		]) {
			observed = { ...scope, resource: "web", ...change };
			await unavailable();
		}
		observed = { ...scope, resource: "web" };
		revision = "v1";
		await unavailable();
		revision = "v2";
		now = 300010;
		await unavailable();
		now = 60;
		inventory = [release(2, "v2")];
		await unavailable();
		inventory = facts;
		traffic = foreign;
		await unavailable();
		traffic = stream;
		withdraw = true;
		await unavailable();
		withdraw = false;
		allowed = true;
		afterRead = () => {
			revision = "v3";
		};
		expect((await consoleRead()).status).toBe(409);
		revision = "v2";
		afterRead = () => {
			observed = { ...scope, resource: "web", tenant: "other" };
		};
		expect((await consoleRead()).status).toBe(403);
		observed = { ...scope, resource: "web" };
		afterRead = () => {
			owner = false;
		};
		const revoked = await consoleRead();
		expect(revoked.status).toBe(403);
		expect(await revoked.text()).not.toMatch(/HTTP 503|probe-1/);
	} finally {
		await server.close();
		rmSync(hoboHome, { recursive: true, force: true });
	}
});

it("serves the project pact, replays health and denies withdrawn, mixed or ambiguous reads and exports", async () => {
	const { stream, foreign } = await requests();
	const hoboHome = mkdtempSync(join(tmpdir(), "hobo-project-pact-"));
	let custom: OperationalFact[] | undefined;
	let window: IncidentStream | undefined;
	let allowed = true,
		mixed = false;
	const policy = { allowed: () => allowed };
	let inventories = 0;
	let now = 60;
	const server = await createControlApiServer({
		hoboHome,
		projects: Object.assign(
			async (req: import("node:http").IncomingMessage) =>
				req.headers.authorization === "owner"
					? {
							scope,
							allowed: () => policy.allowed(),
							stream: mixed ? foreign : (window ?? stream),
							now,
							get facts() {
								inventories++;
								return (
									custom ?? [
										...facts,
										{ ...release(6, "CANARY"), tenant: "other" },
									]
								);
							},
						}
					: undefined,
			{
				resolveChange: async (
					_request: import("node:http").IncomingMessage,
					id: string,
				) => {
					if (id === "other")
						return { ...scope, tenant: "other", revision: "v1" };
					if (id === "staging")
						return { ...scope, environment: "staging", revision: "v1" };
					if (id === "deleted") return { ...scope, revision: "deleted" };
					return id === "release:1" ? { ...scope, revision: "v1" } : undefined;
				},
			},
		),
	});
	const read = (path: string) =>
		fetch(server.url + path, { headers: { authorization: "owner" } });
	const base = "/projects/gallery",
		web = `${base}/revisions/v2/services/web`,
		api = `/v1${web}`;
	const deny = async (r: Response) => {
		expect(r.status).toBe(404);
		expect(await r.text()).toBe("");
	};
	try {
		expect(await (await read("/v1/openapi.json")).text()).toContain(
			"/v1/projects/{project}",
		);
		for (const { request, response } of pact.interactions) {
			const result = await read(
				request.path +
					(request.query ? `?after=${request.query.after[0]}` : ""),
			);
			expect(result.status).toBe(response.status);
			for (const [name, value] of Object.entries(response.headers))
				expect(result.headers.get(name)).toBe(value);
			const body = await result.text();
			expect(body).not.toContain("CANARY");
			expect(JSON.parse(body)).toMatchObject(response.body);
		}
		const ref = "/projects/changes/release%3A1";
		const linked = await read(ref);
		expect(linked.url).toBe(`${server.url + base}/revisions/v1`);
		expect(await linked.text()).toContain("Obtain a fresh verified probe");
		const beforeForeign = inventories;
		await deny(await read("/projects/changes/other"));
		await deny(await read("/projects/changes/staging"));
		expect(inventories).toBe(beforeForeign);
		await deny(await read("/projects/changes/deleted"));
		await deny(await read("/projects/changes/unknown"));
		await deny(await fetch(server.url + ref));
		custom = [release(1, "v1"), release(4, "v2")];
		await deny(await read(ref));
		custom = [release(1, "v1"), release(2, "v1")];
		await deny(await read(ref));
		now = 90000;
		const probe: OperationalFact = {
			...scope,
			kind: "probe",
			seq: 2,
			at: 2,
			probe: { node: "albums", revision: "v1", verified: true, healthy: true },
		};
		custom = [
			release(3, "v2"),
			{ ...probe, seq: 4, at: 4, probe: { ...probe.probe, revision: "v2" } },
			{ ...probe, tenant: "other", at: now },
			probe,
			release(1, "v1"),
		];
		const archived = await read(`/v1${base}/revisions/v1`);
		expect(archived.headers.get("hobo-health-as-of")).toBe("2");
		expect(await archived.json()).toMatchObject({
			seq: 2,
			revision: "v1",
			services: expect.arrayContaining([
				expect.objectContaining({
					id: "albums",
					observed: 2,
					health: "healthy",
				}),
			]),
		});
		expect(await (await read(ref)).text()).toContain("Archived revision");
		const live = await read(`/v1${base}/revisions/v2`);
		expect(live.headers.has("hobo-health-as-of")).toBe(false);
		expect(await live.json()).toMatchObject({
			services: expect.arrayContaining([
				expect.objectContaining({
					id: "albums",
					observed: 4,
					health: "unknown",
				}),
			]),
		});
		custom = [
			release(1, "v1"),
			{ ...probe, at: now + 1 },
			{ ...release(3, "v2"), at: now + 2 },
		];
		expect(await (await read(`/v1${base}/revisions/v1`)).json()).toMatchObject({
			services: expect.arrayContaining([
				expect.objectContaining({ id: "albums", health: "unknown" }),
			]),
		});
		now = 60;
		custom = undefined;
		const root = await read(base);
		expect(root.headers.get("content-security-policy")).toContain(
			"default-src 'none'",
		);
		const html = await root.text();
		expect(html).toContain("Dependency graph");
		expect(html).toContain("1 Jan 1970, 00:00:00 UTC");
		expect(html).toContain("Check the failed dependency");
		expect(html).not.toContain("CANARY");
		expect(await (await read(`${base}/revisions/v1`)).text()).toContain(
			"Obtain a fresh verified probe",
		);
		expect(await (await read(web)).text()).toContain("HTTP 503");
		const download = await read(`${api}?export=1`);
		expect(download.headers.get("content-disposition")).toContain("attachment");
		expect(await download.text()).not.toContain("CANARY");
		window = new IncidentStream(scope, {
			send: async () => ({ status: "rejected", code: "capacity" }),
		});
		for (const ordinal of [1, 4])
			await window.append({
				...scope,
				at: 10 + ordinal,
				request: "CANARY",
				revision: "v2",
				service: "web",
				status: 200,
				durationMs: 5,
				ordinal,
			});
		expect(await (await read(web)).text()).toContain("Missing samples 2–3");
		expect(await (await read(`${web}?after=9`)).text()).toContain(
			"The stream restarted",
		);
		window = undefined;
		custom = [
			...facts,
			{ ...scope, kind: "yard", seq: 6, at: 6, readable: false },
		];
		expect(await (await read(base)).text()).toContain("Incomplete history");
		const vulnerable = `sha256:${"a".repeat(64)}`;
		const patched = `sha256:${"b".repeat(64)}`;
		custom = [
			release(1, "v1", vulnerable),
			{
				...scope,
				kind: "notice",
				seq: 2,
				at: 2,
				notice: {
					advisory: "image-leak",
					verified: true,
					affected: [vulnerable],
					fixed: [patched],
				},
			},
			release(3, "v2", patched),
			...facts.slice(2).map((fact) => ({
				...fact,
				seq: fact.seq + 1,
				at: fact.at + 1,
			})),
		];
		const advised = await (await read(base)).text();
		expect(advised).toContain("image-leak · fixed");
		expect(advised).toContain("Keep the verified receipt.");
		const exposure = advised.slice(advised.indexOf("Past exposure"));
		for (const node of nodes)
			expect(exposure).toContain(`<li>${node} · image-leak · v1 · `);
		expect(exposure).not.toContain("image-leak · v2");
		custom = Array.from({ length: 100_001 }, () => release(1, "v1"));
		await deny(await read(base));
		custom = undefined;
		await deny(
			await fetch(server.url + base, {
				method: "POST",
				headers: { authorization: "owner", "content-type": "application/json" },
				body: "{}",
			}),
		);
		for (const path of [
			`${ref}?after=1`,
			`${base}/revisions/v2/services/ghost`,
			`${api}?after=9007199254740992`,
			"/projects/other",
			`${base}/revisions/CANARY`,
			`${api}?after=1&after=3`,
			`${api}?after=1e2`,
			`${api}?after=-1`,
			`${api}?tenant=other`,
			`${api}?export=0`,
			`${base}%2Fv1`,
		])
			await deny(await read(path));
		await deny(await fetch(server.url + api));
		mixed = true;
		await deny(await read(api));
		mixed = false;
		const beforeDenial = inventories;
		Object.assign(policy, { allowed: async () => false });
		await deny(await read(ref));
		await deny(await read(`${api}?export=1`));
		Object.assign(policy, {
			allowed: async () => {
				throw new Error("CANARY");
			},
		});
		await deny(await read(base));
		Object.assign(policy, { allowed: async () => true });
		await deny(await read(base));
		expect(inventories).toBe(beforeDenial);
		Object.assign(policy, {
			allowed: () => inventories === beforeDenial || Promise.resolve(false),
		});
		await deny(await read(`${api}?export=1`));
		expect(inventories).toBe(beforeDenial + 1);
		policy.allowed = () => allowed;
		allowed = false;
		await deny(await read(ref));
		for (const path of [web, base, api, `${api}?export=1`])
			await deny(await read(path));
	} finally {
		await server.close();
		rmSync(hoboHome, { recursive: true, force: true });
	}
});
