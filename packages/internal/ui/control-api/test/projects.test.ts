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
function release(seq: number, revision: string): OperationalFact {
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
it("serves the project pact, replays health and denies withdrawn, mixed or ambiguous reads and exports", async () => {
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
	const hoboHome = mkdtempSync(join(tmpdir(), "hobo-project-pact-"));
	let allowed = true,
		mixed = false;
	const server = await createControlApiServer({
		hoboHome,
		projects: async (req) =>
			req.headers.authorization === "owner"
				? {
						scope,
						allowed: () => allowed,
						stream: mixed ? foreign : stream,
						now: 60,
						facts: [...facts, { ...release(6, "CANARY"), tenant: "other" }],
					}
				: undefined,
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
		const root = await read(base);
		expect(root.headers.get("content-security-policy")).toContain(
			"default-src 'none'",
		);
		const html = await root.text();
		expect(html).toContain("Dependency graph");
		expect(html).toContain("Check the failed dependency");
		expect(html).not.toContain("CANARY");
		expect(await (await read(`${base}/revisions/v1`)).text()).toContain(
			"Obtain a fresh verified probe",
		);
		expect(await (await read(web)).text()).toContain("HTTP 503");
		const download = await read(`${api}?export=1`);
		expect(download.headers.get("content-disposition")).toContain("attachment");
		expect(await download.text()).not.toContain("CANARY");
		for (const path of [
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
		allowed = false;
		for (const path of [web, base, api, `${api}?export=1`])
			await deny(await read(path));
	} finally {
		await server.close();
		rmSync(hoboHome, { recursive: true, force: true });
	}
});
