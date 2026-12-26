import {
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { isJsonObject } from "@hobo/core/json-value";
import { describe, expect, it } from "vitest";

import {
	type LaneDeps,
	laneResourceName,
	type ManagedPostgres,
	runManagedPostgresLane,
} from "./support/managed-postgres-lane.js";
import {
	cloudSqlPostgres,
	neonPostgres,
	type ProviderDeps,
	prismaPostgres,
} from "./support/managed-postgres-providers.js";
import type { PostgresSession } from "./support/postgres-session.js";

const RUN = "0a1b2c3d";
const NAME = laneResourceName(RUN);
const TOKEN = "lane-token";
const PASSWORD = "lane-password";

interface Call {
	readonly method: string;
	readonly url: URL;
	readonly body: JsonObject;
}

type Reply = readonly [status: number, body?: JsonObject] | "drop";

function fakeApi(answer: (call: Call) => Reply) {
	const calls: Call[] = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
		const sent = await request.text();
		const call = {
			method: request.method,
			url: new URL(request.url),
			body: sent === "" ? {} : parseJsonObject(sent),
		};
		calls.push(call);
		const reply = answer(call);
		if (reply === "drop") throw new TypeError("socket closed");
		const [status, body] = reply;
		return new Response(status === 204 ? null : JSON.stringify(body ?? {}), {
			status,
			headers: { "content-type": "application/json" },
		});
	};
	const deps: ProviderDeps = { fetchImpl, sleep: async () => {} };
	return { calls, deps };
}

function objectAt(body: JsonObject, field: string): JsonObject {
	const value = Object.hasOwn(body, field) ? body[field] : undefined;
	return isJsonObject(value) ? value : {};
}

function laneDeps(overrides: Partial<LaneDeps> = {}) {
	const sessions: PostgresSession[] = [];
	let time = Date.UTC(2026, 11, 23);
	const deps: LaneDeps = {
		identify: async (session) => {
			sessions.push(session);
			return "18.1";
		},
		check: async () => [{ id: "verified-tls", passed: true }],
		sleep: async (ms) => {
			time += ms;
		},
		now: () => time,
		...overrides,
	};
	return { deps, sessions };
}

function neonApi(
	options: { readonly create?: Reply; readonly deletes?: number } = {},
) {
	const projects = new Set(["other-project"]);
	let refusals = options.deletes ?? 0;
	const api = fakeApi(({ method, url, body }) => {
		if (method === "POST") {
			projects.add("lane-project");
			expect(body).toEqual({
				project: { name: NAME, org_id: "org-lane", region_id: "aws-eu-west-2" },
			});
			return (
				options.create ?? [
					201,
					{
						project: { id: "lane-project" },
						connection_uris: [
							{
								connection_parameters: {
									host: "ep-lane.neon.tech",
									pooler_host: "ep-lane-pooler.neon.tech",
									database: "neondb",
									role: "neondb_owner",
									password: PASSWORD,
								},
							},
						],
					},
				]
			);
		}
		if (method === "DELETE") {
			if (refusals > 0) {
				refusals -= 1;
				return [423];
			}
			projects.delete(url.pathname.split("/").at(-1) ?? "");
			return [200];
		}
		if (url.searchParams.has("cursor")) return [200, { projects: [] }];
		return [
			200,
			{
				projects: [...projects].map((id) => ({
					id,
					name: id === "lane-project" ? NAME : `${NAME}-someone-else`,
				})),
				pagination: { cursor: "next" },
			},
		];
	});
	const provider = neonPostgres(
		{ organizationId: "org-lane", region: "aws-eu-west-2" },
		TOKEN,
		api.deps,
	);
	return { ...api, projects, provider };
}

describe("managed PostgreSQL lane", () => {
	it("provisions Neon, checks the direct host and deletes only its own project", async () => {
		const { projects, provider } = neonApi();
		const { deps, sessions } = laneDeps();
		const receipt = await runManagedPostgresLane(RUN, provider, deps);
		expect(sessions).toEqual([
			{
				host: "ep-lane.neon.tech",
				port: 5432,
				database: "neondb",
				user: "neondb_owner",
				password: PASSWORD,
				certificateNamesHost: true,
			},
		]);
		expect(receipt).toEqual({
			schema: "hobo.managed-postgres-receipt/v1",
			product: "neon.managed-postgres/v1",
			run: RUN,
			startedAt: "2026-12-23T00:00:00.000Z",
			finishedAt: "2026-12-23T00:00:00.000Z",
			provisioned: true,
			serverVersion: "18.1",
			conformance: [{ id: "verified-tls", passed: true }],
			cleanup: { remaining: 0 },
		});
		expect([...projects]).toEqual(["other-project"]);
	});

	it("finds and deletes a project whose create request was cut off", async () => {
		const { projects, provider } = neonApi({ create: "drop" });
		const receipt = await runManagedPostgresLane(
			RUN,
			provider,
			laneDeps().deps,
		);
		expect(receipt).toMatchObject({
			provisioned: false,
			failure: "Neon did not answer the request to create a project",
			cleanup: { remaining: 0 },
		});
		expect([...projects]).toEqual(["other-project"]);
	});

	it("retries a refused deletion and reports what it could not delete", async () => {
		const retried = neonApi({ deletes: 2 });
		expect(
			(await runManagedPostgresLane(RUN, retried.provider, laneDeps().deps))
				.cleanup,
		).toEqual({ remaining: 0 });
		const refused = neonApi({ deletes: Number.POSITIVE_INFINITY });
		expect(
			(await runManagedPostgresLane(RUN, refused.provider, laneDeps().deps))
				.cleanup,
		).toEqual({
			remaining: 1,
			failure: "Neon answered 423 to the request to delete the project",
		});
	});

	it("deletes the database when it never accepts a session or a check throws", async () => {
		for (const [override, failure] of [
			[
				{
					identify: async () => {
						throw new Error(`refused ${PASSWORD}`);
					},
				},
				"the server accepted no verified TLS session in 5 minutes",
			],
			[
				{
					check: async () => {
						throw new Error(`broke ${PASSWORD}`);
					},
				},
				"unexpected failure",
			],
		] as const) {
			const { projects, provider } = neonApi();
			const receipt = await runManagedPostgresLane(
				RUN,
				provider,
				laneDeps(override).deps,
			);
			expect(receipt).toMatchObject({ failure, cleanup: { remaining: 0 } });
			expect(JSON.stringify(receipt)).not.toContain(PASSWORD);
			expect([...projects]).toEqual(["other-project"]);
		}
	});

	it("does not call a run clean when the provider cannot list its projects", async () => {
		const provider: ManagedPostgres = {
			product: "test.postgres/v1",
			provision: async () => {
				throw new Error("cut off");
			},
			find: async () => {
				throw new Error("unavailable");
			},
			remove: async () => {},
		};
		expect(
			(await runManagedPostgresLane(RUN, provider, laneDeps().deps)).cleanup,
		).toEqual({ remaining: 0, failure: "unexpected failure" });
	});

	it("requires consecutive quiet checks after an interrupted create", async () => {
		let time = 0;
		let live = false;
		let finds = 0;
		const provider: ManagedPostgres = {
			product: "test.postgres/v1",
			provision: async () => {
				throw new Error("cut off");
			},
			find: async () => {
				finds += 1;
				if (finds % 8 === 0) throw new Error("unavailable");
				if (finds === 20) live = true;
				return live ? ["late"] : [];
			},
			remove: async () => {
				live = false;
			},
		};
		const { deps } = laneDeps({
			sleep: async (ms) => {
				time += ms;
			},
			now: () => time,
		});
		const { cleanup } = await runManagedPostgresLane(RUN, provider, deps);
		expect(live).toBe(false);
		expect(finds).toBeGreaterThan(20);
		expect(cleanup.failure).toBeDefined();
	});

	it("provisions Prisma Postgres and empties a project it may not delete whole", async () => {
		const databases = new Set(["db_default", "db_lane"]);
		let project = false;
		const { deps } = fakeApi(({ method, url, body }) => {
			const path = url.pathname;
			if (method === "POST") {
				project = true;
				expect(body).toEqual({
					name: NAME,
					region: "eu-west-3",
					createDatabase: true,
				});
				return [
					201,
					{
						data: {
							id: "proj_lane",
							database: {
								connections: [
									{ endpoints: { accelerate: { host: "other" } } },
									{
										endpoints: {
											direct: {
												connectionString: `postgres://lane:${PASSWORD}@db.prisma.io:5432/postgres?sslmode=require`,
											},
										},
									},
								],
							},
						},
					},
				];
			}
			if (path.startsWith("/v1/databases/")) {
				if (path.endsWith("/db_default")) return [403];
				databases.delete("db_lane");
				return [204];
			}
			if (method === "DELETE") {
				if (databases.has("db_lane")) return [400];
				project = false;
				return [204];
			}
			if (path.endsWith("/databases"))
				return [200, { data: [...databases].map((id) => ({ id })) }];
			return url.searchParams.get("cursor") === "second"
				? [
						200,
						{
							data: project ? [{ id: "proj_lane", name: NAME }] : [],
							pagination: { hasMore: false, nextCursor: null },
						},
					]
				: [
						200,
						{
							data: [{ id: "proj_other", name: "production" }],
							pagination: { hasMore: true, nextCursor: "second" },
						},
					];
		});
		const lane = laneDeps();
		const receipt = await runManagedPostgresLane(
			RUN,
			prismaPostgres({ region: "eu-west-3" }, TOKEN, deps),
			lane.deps,
		);
		expect(lane.sessions).toMatchObject([
			{ host: "db.prisma.io", database: "postgres", password: PASSWORD },
		]);
		expect(receipt).toMatchObject({
			product: "prisma.postgres/v1",
			provisioned: true,
			cleanup: { remaining: 0 },
		});
		expect(project).toBe(false);
	});

	it.each([
		{ mode: "GOOGLE_MANAGED_INTERNAL_CA", host: "203.0.113.7", named: false },
		{ mode: "GOOGLE_MANAGED_CAS_CA", host: "lane.sql.goog", named: true },
	])(
		"provisions Cloud SQL through its resolver and trusts $mode",
		async ({ mode, host, named }) => {
			const instance = `/v1/projects/lane/instances/${NAME}`;
			let exists = false;
			let userLabels: JsonValue = {};
			const { calls, deps } = fakeApi(({ method, url, body }) => {
				if (url.pathname.includes("/operations/"))
					return [200, { name: "op", status: "DONE" }];
				if (method === "DELETE") exists = false;
				if (method === "POST" && url.pathname.endsWith("/instances")) {
					exists = true;
					userLabels = objectAt(body, "settings").userLabels ?? {};
				}
				if (method !== "GET") return [200, { name: "op", status: "RUNNING" }];
				if (!exists) return [404, { error: { code: 404 } }];
				return [
					200,
					{
						name: NAME,
						region: "europe-west2",
						databaseVersion: "POSTGRES_15",
						state: "RUNNABLE",
						dnsName: "lane.sql.goog.",
						ipAddresses: [
							{ type: "OUTGOING", ipAddress: "203.0.113.8" },
							{ type: "PRIMARY", ipAddress: "203.0.113.7" },
						],
						serverCaCert: { cert: "lane-ca" },
						settings: { ipConfiguration: { serverCaMode: mode }, userLabels },
					},
				];
			});
			const lane = laneDeps();
			const receipt = await runManagedPostgresLane(
				RUN,
				cloudSqlPostgres(
					{
						projectId: "lane",
						region: "europe-west2",
						tier: "db-custom-1-3840",
						clientCidr: "203.0.113.9/32",
					},
					TOKEN,
					deps,
				),
				lane.deps,
			);
			expect(receipt).toMatchObject({
				product: "gcp.cloud-sql-postgres/v1",
				provisioned: true,
				cleanup: { remaining: 0 },
			});
			expect(lane.sessions).toMatchObject([
				{ host, ca: "lane-ca", certificateNamesHost: named },
			]);
			const writes = calls.filter(({ method }) => method !== "GET");
			expect(
				writes.map(({ method, url }) => `${method} ${url.pathname}`),
			).toEqual([
				"POST /v1/projects/lane/instances",
				`PATCH ${instance}`,
				`POST ${instance}/users`,
				`DELETE ${instance}`,
			]);
			expect(writes[1]?.body).toEqual({
				settings: {
					ipConfiguration: {
						ipv4Enabled: true,
						sslMode: "ENCRYPTED_ONLY",
						authorizedNetworks: [
							{ name: "hobo-live", value: "203.0.113.9/32" },
						],
					},
				},
			});
		},
	);
});
