import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { JsonObject } from "@hobo/core/json";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	createVercelClient,
	VercelApiError,
	type VercelFetch,
	type VercelFetchResponse,
} from "../src/deployment-client.js";

const MANAGEMENT_PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-vercel-management-api.pact.json",
		import.meta.url,
	),
);
const MANAGEMENT_PACT = parsePactDocument(
	JSON.parse(readFileSync(MANAGEMENT_PACT_PATH, "utf8")),
	MANAGEMENT_PACT_PATH,
);

const TOKEN = "synthetic-vercel-token-for-tests";
const TEAM = "team_000000000000000000000000";
const PROJECT = "prj_0000000000000000000000000000";
const UNSERVED_PROJECT = "prj_1111111111111111111111111111";

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function pactWorld(lifecycle?: PactLifecycle): PactWorld {
	const world = pactBackedTransport(
		MANAGEMENT_PACT,
		lifecycle === undefined ? {} : { lifecycle },
	);
	worlds.push(world);
	return world;
}

function promotionLifecycle(input: {
	readonly projectRead: string;
	readonly promote: string;
	readonly live: string;
	readonly afterPromote: string;
	readonly settled: string;
}): PactLifecycle {
	return {
		initial: "live",
		created: "settled",
		creates: [input.promote],
		identity: "client-supplied",
		answers: {
			live: { [input.projectRead]: input.live },
			promoted: { [input.projectRead]: input.afterPromote },
			settled: { [input.projectRead]: input.settled },
		},
		transitions: {
			[input.projectRead]: "settled",
			[input.promote]: "promoted",
		},
	};
}

const LIVE = "project read while production serves dpl_live";
const STAGED = "project read after production moved to dpl_staged1";
const UNASSIGNED =
	"project read while a queued promotion has left no production assignment yet";
const PROJECT_READ = `GET /v9/projects/${PROJECT}`;
const QUEUED_PROMOTE = `POST /v10/projects/${PROJECT}/promote/dpl_staged1`;

function client(world: PactWorld, options: { readonly teamId?: string } = {}) {
	const sleeps: number[] = [];
	return {
		sleeps,
		client: createVercelClient({
			token: TOKEN,
			...options,
			fetch: world.fetchImpl,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		}),
	};
}

function sentRequests(world: PactWorld) {
	return world.calls.map((call) => `${call.method} ${call.path}`);
}

describe("promote and rollback", () => {
	it("promotes a deployment by id with no body, team-scoped, and confirms production", async () => {
		const teamRead = `GET /v9/projects/${PROJECT}?teamId=${TEAM}`;
		const teamPromote = `POST /v10/projects/${PROJECT}/promote/dpl_staged1?teamId=${TEAM}`;
		const world = pactWorld(
			promotionLifecycle({
				projectRead: teamRead,
				promote: teamPromote,
				live: "team-scoped project read while production serves dpl_live",
				afterPromote:
					"team-scoped project read after production moved to dpl_staged1",
				settled:
					"team-scoped project read after production moved to dpl_staged1",
			}),
		);
		await client(world, { teamId: TEAM }).client.promoteDeployment(
			PROJECT,
			"dpl_staged1",
		);
		expect(sentRequests(world)).toEqual([teamRead, teamPromote, teamRead]);
		const promote = world.calls[1];
		expect(promote?.body).toBeUndefined();
		expect(promote?.headers).toEqual({ authorization: `Bearer ${TOKEN}` });
	});

	it("accepts 202 (promotion queued) as success", async () => {
		const world = pactWorld(
			promotionLifecycle({
				projectRead: PROJECT_READ,
				promote: QUEUED_PROMOTE,
				live: LIVE,
				afterPromote: STAGED,
				settled: STAGED,
			}),
		);
		const { client: vercel, sleeps } = client(world);
		await expect(
			vercel.promoteDeployment(PROJECT, "dpl_staged1"),
		).resolves.toBeUndefined();
		expect(sentRequests(world)).toEqual([
			PROJECT_READ,
			QUEUED_PROMOTE,
			PROJECT_READ,
		]);
		expect(sleeps).toEqual([]);
	});

	it("polls a queued promotion until the production read-back names it", async () => {
		const world = pactWorld(
			promotionLifecycle({
				projectRead: PROJECT_READ,
				promote: QUEUED_PROMOTE,
				live: LIVE,
				afterPromote: LIVE,
				settled: STAGED,
			}),
		);
		const { client: vercel, sleeps } = client(world);
		await expect(
			vercel.promoteDeployment(PROJECT, "dpl_staged1"),
		).resolves.toBeUndefined();
		expect(world.calls.map((call) => call.method)).toEqual([
			"GET",
			"POST",
			"GET",
			"GET",
		]);
		expect(sleeps).toEqual([1000]);
	});

	it("polls through a read-back with no production assignment yet", async () => {
		const world = pactWorld(
			promotionLifecycle({
				projectRead: PROJECT_READ,
				promote: QUEUED_PROMOTE,
				live: LIVE,
				afterPromote: UNASSIGNED,
				settled: STAGED,
			}),
		);
		const { client: vercel, sleeps } = client(world);
		await expect(
			vercel.promoteDeployment(PROJECT, "dpl_staged1"),
		).resolves.toBeUndefined();
		expect(world.calls).toHaveLength(4);
		expect(sleeps).toEqual([1000]);
	});

	it("fails typed when Vercel refuses the promotion, without the token", async () => {
		const world = pactWorld();
		const refused = client(world).client.promoteDeployment(
			PROJECT,
			"dpl_unready1",
		);
		await expect(refused).rejects.toBeInstanceOf(VercelApiError);
		await expect(refused).rejects.toMatchObject({
			status: 409,
			code: "deployment_not_ready",
			message: expect.not.stringContaining(TOKEN),
		});
		expect(sentRequests(world)).toEqual([
			PROJECT_READ,
			`POST /v10/projects/${PROJECT}/promote/dpl_unready1`,
		]);
	});

	it("rolls production back to an earlier deployment, with a bounded description", async () => {
		const world = pactWorld();
		await client(world, { teamId: TEAM }).client.rollbackProduction(
			PROJECT,
			"dpl_previous",
			"hobo ci deploy: production verification failed",
		);
		expect(world.calls).toHaveLength(1);
		const url = new URL(`https://api.vercel.com${world.calls[0]?.path ?? ""}`);
		expect(url.pathname).toBe(`/v1/projects/${PROJECT}/rollback/dpl_previous`);
		expect(url.searchParams.get("teamId")).toBe(TEAM);
		expect(url.searchParams.get("description")).toBe(
			"hobo ci deploy: production verification failed",
		);
		expect(world.calls[0]?.method).toBe("POST");
	});

	it("refuses an id that is not a Vercel id before sending anything", async () => {
		const world = pactWorld();
		const vercel = client(world).client;
		await expect(
			vercel.promoteDeployment(PROJECT, "../dpl_x"),
		).rejects.toThrow();
		await expect(
			vercel.rollbackProduction("prj/../other", "dpl_x"),
		).rejects.toThrow();
		expect(world.calls).toHaveLength(0);
	});

	it("reports a rollback the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(MANAGEMENT_PACT);
		await createVercelClient({
			token: "unrecorded-token",
			teamId: TEAM,
			fetch: world.fetchImpl,
		})
			.rollbackProduction(
				PROJECT,
				"dpl_previous",
				"hobo ci deploy: production verification failed",
			)
			.catch(() => undefined);
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["header-mismatch"]);
	});
});

describe("what production serves, and what a Freight staged", () => {
	it("reads the canonical project id and the deployment production serves", async () => {
		const world = pactWorld();
		expect(
			await client(world, { teamId: TEAM }).client.readProject("hobo-ci"),
		).toEqual({
			id: PROJECT,
			productionDeploymentId: "dpl_live",
		});
		expect(sentRequests(world)).toEqual([
			`GET /v9/projects/hobo-ci?teamId=${TEAM}`,
		]);
	});

	it("answers undefined for a project production has never served", async () => {
		const world = pactWorld();
		expect(await client(world).client.readProject(UNSERVED_PROJECT)).toEqual({
			id: UNSERVED_PROJECT,
		});
	});

	it("lists production builds with their meta, newest first as Vercel answers", async () => {
		const world = pactWorld();
		const found = await client(world, {
			teamId: TEAM,
		}).client.listProjectDeployments({
			project: PROJECT,
			target: "production",
			limit: 500,
		});
		expect(found).toEqual([
			{
				id: "dpl_staged",
				url: "https://hobo-ci-staged.vercel.app",
				readyState: "READY",
				target: "production",
				createdAt: 1_794_600_000_000,
				meta: { hoboFreight: "frt_1", hoboSha: "a".repeat(40) },
			},
		]);
		const url = new URL(`https://api.vercel.com${world.calls[0]?.path ?? ""}`);
		expect(url.pathname).toBe("/v6/deployments");
		expect(url.searchParams.get("projectId")).toBe(PROJECT);
		expect(url.searchParams.get("target")).toBe("production");
		expect(url.searchParams.get("limit")).toBe("100");
		expect(url.searchParams.get("teamId")).toBe(TEAM);
	});
});

describe("deployment listings outside the documented shape", () => {
	function reply(body: JsonObject): VercelFetchResponse {
		return {
			ok: true,
			status: 200,
			async text() {
				return JSON.stringify(body);
			},
			async json() {
				return body;
			},
		};
	}

	function answering(body: JsonObject): VercelFetch {
		return async () => reply(body);
	}

	it("drops entries without an id, entries that are not objects and non-string meta", async () => {
		const vercel = createVercelClient({
			token: TOKEN,
			fetch: answering({
				deployments: [
					{
						uid: "dpl_staged",
						url: "hobo-ci-staged.vercel.app",
						state: "READY",
						meta: { hoboFreight: "frt_1", n: 3 },
					},
					{ url: "no-id.vercel.app" },
					"not an object",
				],
			}),
		});
		expect(await vercel.listProjectDeployments({ project: PROJECT })).toEqual([
			{
				id: "dpl_staged",
				url: "https://hobo-ci-staged.vercel.app",
				readyState: "READY",
				meta: { hoboFreight: "frt_1" },
			},
		]);
	});

	it("keeps a __proto__ meta key as data", async () => {
		const vercel = createVercelClient({
			token: TOKEN,
			fetch: answering({
				deployments: [
					{
						uid: "dpl_staged",
						meta: JSON.parse('{"__proto__":"x","hoboFreight":"frt_1"}'),
					},
				],
			}),
		});
		const [found] = await vercel.listProjectDeployments({ project: PROJECT });
		expect(Object.entries(found?.meta ?? {})).toEqual([
			["__proto__", "x"],
			["hoboFreight", "frt_1"],
		]);
	});
});
