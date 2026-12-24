import { clone, create } from "@bufbuild/protobuf";
import {
	AccountSchema,
	type Configuration,
	ConfigurationSchema,
	ConnectionSchema,
	type Job,
	journalActivity,
	LeaseSchema,
	OfferSchema,
	type RunnerRouteEvent,
} from "@hobo/ci-core";
import {
	leaseRouteEvent,
	type ReservedLease,
} from "@hobo/ci-core/runner-order";
import { routeJournalConformance } from "@hobo/ci-core/runner-order/testing";
import { createEphemeralRing, parseEphemeralTtlMs } from "@hobo/core";
import {
	createManualClock,
	createMemoryRedisExecutor,
	createRedisEphemeralState,
} from "@hobo/data-kv";
import { afterEach, describe, expect, it } from "vitest";
import type { RouteIdentity } from "../src/oidc.js";
import { routeProvider } from "../src/provider-routing.js";
import {
	parseProviderSettings,
	updateProviderSettings,
} from "../src/provider-settings.js";
import {
	CacheRouteJournal,
	RELAY_ROUTE_CAPACITY,
	RELAY_ROUTE_TTL_MS,
	relayCacheKeys,
} from "../src/relay-cache/index.js";
import { createConnectedReadApi } from "../src/relay-wiring.js";
import { type RouteRecorder, recordRoute } from "../src/route-recorder.js";
import { buildRunnerIntegration } from "../src/runner-integrations.js";
import {
	GithubSimulator,
	simulatorTransport,
} from "../src/testing/github-simulator/index.js";
import {
	configuration,
	job,
	NOW,
	openRelayCache,
} from "./relay-cache-fixtures.js";

const NOW_MS = Date.parse(NOW);

function named(id: number) {
	return Object.assign(job(id), { name: `test ${id}` });
}

function withOffers(isolatedOnly = true): Configuration {
	const config = configuration();
	const [account] = config.accounts;
	const [connection] = config.connections;
	const [box] = account?.offers ?? [];
	if (!account || !connection || !box) throw new Error("fixture account");
	connection.isolatedOnly = isolatedOnly;
	account.budgetMicros = 1_000_000;
	account.offers = [
		box,
		create(OfferSchema, {
			...box,
			id: "hosted",
			provider: "blacksmith",
			providerAccountId: "bs",
			runsOn: "blacksmith-2vcpu-ubuntu-2404",
			backend: "gh-actions",
			priceMicrosPerMinute: 4_000,
			budgetMicros: 1_000_000,
		}),
	];
	return config;
}

function opened(
	config = configuration(),
	hook?: (reserved: ReservedLease) => Promise<void> | void,
) {
	const diagnostics: [string, Readonly<Record<string, number | string>>][] = [];
	const seen: ReservedLease[] = [];
	const harness = openRelayCache(config, {
		onLeaseReserved: hook ?? ((reserved) => void seen.push(reserved)),
		onDiagnostic: (event, detail) => diagnostics.push([event, detail]),
	});
	const [account] = config.accounts;
	if (!account) throw new Error("fixture account");
	const journal = new CacheRouteJournal({
		state: harness.state,
		environment: "test",
		nowMs: harness.clock.now,
	});
	return {
		...harness,
		diagnostics,
		seen,
		journal,
		reserve: (id: number, init: Partial<Pick<Job, "isolatedRequired">> = {}) =>
			harness.store.reserve(account, Object.assign(named(id), init), NOW, 1),
	};
}

const everything = {
	accountId: "hobo-labs",
	repository: undefined,
	sinceMs: 0,
	limit: 5_000,
};

async function reservedOnce(): Promise<ReservedLease> {
	const { reserve, seen } = opened();
	await reserve(1);
	const [reserved] = seen;
	if (!reserved) throw new Error("no lease was announced");
	return reserved;
}

describe("the hosted relay's route journal", () => {
	it("keeps the journal contract", async () => {
		await routeJournalConformance(() => {
			const clock = createManualClock(10_000);
			return new CacheRouteJournal({
				state: createRedisEphemeralState({
					executor: createMemoryRedisExecutor({ now: clock.now }),
				}),
				environment: "test",
				nowMs: clock.now,
			});
		});
	});

	it("forgets decisions after its retention, and the oldest past its size", async () => {
		const { journal, clock } = opened();
		const event = leaseRouteEvent(await reservedOnce(), "relay-1");
		for (let n = 0; n <= RELAY_ROUTE_CAPACITY; n++)
			await journal.record(Object.assign({}, event, { jobId: `lease-${n}` }));
		const kept = await journal.decisions(everything);
		expect(kept).toHaveLength(RELAY_ROUTE_CAPACITY);
		expect(kept.some(({ jobId }) => jobId === "lease-0")).toBe(false);
		clock.advance(RELAY_ROUTE_TTL_MS + 1);
		expect(await journal.decisions(everything)).toEqual([]);
	});

	it("skips an entry it cannot read", async () => {
		const { state, journal } = opened();
		await journal.record(leaseRouteEvent(await reservedOnce(), "relay-1"));
		const ring = relayCacheKeys("test").routeRing("hobo-labs");
		await createEphemeralRing(state, {
			name: ring,
			capacity: RELAY_ROUTE_CAPACITY,
			ttlMs: parseEphemeralTtlMs(RELAY_ROUTE_TTL_MS),
		}).append("{");
		expect(await journal.decisions(everything)).toHaveLength(1);
	});
});

describe("a lease the cache store reserves", () => {
	it("is announced once, with a reason for every offer passed over", async () => {
		const { reserve, seen } = opened(withOffers());
		const lease = await reserve(1);
		expect((await reserve(1))?.id).toBe(lease?.id);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.lease).toMatchObject({
			id: lease?.id,
			offerId: "box-isolated",
		});
		expect(
			seen[0]?.passedOver.map(({ reason, detail }) => [reason, detail]),
		).toEqual([["offer_unusable", "offer hosted: it cannot isolate this job"]]);
	});

	it("says when a paid offer waits for the spend already held", async () => {
		const config = withOffers(false);
		const free = config.accounts[0]?.offers[1];
		if (!free) throw new Error("fixture offer");
		config.accounts[0]?.offers.push(
			create(OfferSchema, {
				...free,
				id: "free",
				providerAccountId: "bs-free",
				priceMicrosPerMinute: 0,
			}),
		);
		const { reserve, seen } = opened(config);
		await reserve(1, { isolatedRequired: false });
		expect(seen[0]?.lease.offerId).toBe("free");
		expect(
			seen[0]?.passedOver.map(({ reason, detail }) => [reason, detail]),
		).toEqual([
			[
				"offer_unusable",
				"offer box-isolated: it has no workflow to run this job",
			],
			["budget_limit", "offer hosted: the spend already held is not known yet"],
		]);
	});

	it("is announced once when many relays reserve it together", async () => {
		const seen: ReservedLease[] = [];
		const harness = opened(configuration(), (reserved) => {
			seen.push(reserved);
		});
		const [account] = configuration().accounts;
		if (!account) throw new Error("fixture account");
		const leases = await Promise.all(
			Array.from({ length: 8 }, () =>
				harness.peer().reserve(account, named(1), NOW, 1),
			),
		);
		expect(new Set(leases.map((lease) => lease?.id)).size).toBe(1);
		expect(seen).toHaveLength(1);
	});

	it("stands when the announcement fails, which is reported", async () => {
		const { reserve, store, diagnostics } = opened(
			configuration(),
			async () => {
				throw new Error("journal unavailable");
			},
		);
		const lease = await reserve(1);
		expect((await store.get(lease?.id ?? ""))?.state).toBe("reserved");
		expect(diagnostics).toEqual([
			["hobo_ci_route_record_failed", { mode: "lease" }],
		]);
	});
});

describe("recording a decision", () => {
	const event = async () => leaseRouteEvent(await reservedOnce(), "relay-1");

	it.each([
		["throws", () => Promise.reject(new Error("cache down"))],
		["never answers", () => new Promise<void>(() => undefined)],
	])("gives up and reports it when the journal %s", async (_name, record) => {
		const failed: string[] = [];
		const kept = await event();
		await recordRoute(
			{
				journal: { record },
				node: "relay-1",
				limitMs: 5,
				onFailure: (mode) => {
					failed.push(mode);
					throw new Error("log down");
				},
			},
			"lease",
			() => kept,
		);
		expect(failed).toEqual(["lease"]);
	});
});

const sims: GithubSimulator[] = [];
afterEach(() => {
	for (const sim of sims.splice(0))
		expect(sim.fidelityViolations()).toEqual([]);
});

function providers() {
	const configure = (
		current: ReturnType<typeof parseProviderSettings>,
		key: "depot" | "blacksmith" | "namespace" | "warpbuild",
		priority: number,
		enabled: boolean,
	) =>
		updateProviderSettings(
			current,
			JSON.stringify({
				integration: { ...buildRunnerIntegration(key), enabled },
				routing: {
					repositoryIds: [101],
					priority,
					publicRepositories: false,
					primaryLabels: true,
				},
			}),
		);
	const settings = [
		["depot", 2, true],
		["blacksmith", 1, false],
		["namespace", 3, true],
		["warpbuild", 4, false],
	] as const;
	return JSON.stringify(
		settings.reduce(
			(current, [key, priority, enabled]) =>
				configure(current, key, priority, enabled),
			parseProviderSettings(),
		),
	);
}

async function providerRoute(recorder: (nowMs: () => number) => RouteRecorder) {
	const sim = new GithubSimulator();
	sims.push(sim);
	const queued = sim.queueJob({
		repository: "octo/app",
		name: "route",
		labels: ["runner-a"],
	});
	sim.registerRunner({
		name: "runner-a",
		repository: "octo/app",
		labels: ["runner-a"],
	});
	sim.claim("runner-a");
	const transport = simulatorTransport(sim);
	const reply = await transport.request(
		1,
		`/repos/octo/app/actions/runs/${queued.runId}`,
	);
	const run = await reply.json();
	const identity: RouteIdentity = {
		verify: async () => ({
			iss: "https://token.actions.githubusercontent.com",
			aud: "relay",
			exp: 0,
			nbf: 0,
			iat: 0,
			repository_id: "101",
			repository: "octo/app",
			run_id: `${queued.runId}`,
			run_attempt: "1",
			workflow_sha: run.head_sha,
			workflow_ref: "octo/app/.github/workflows/ci.yml@refs/heads/main",
			event_name: run.event,
			sha: run.head_sha,
		}),
	};
	const config = create(ConfigurationSchema, {
		accounts: [create(AccountSchema, { id: "acct-1" })],
		connections: [
			create(ConnectionSchema, {
				accountId: "acct-1",
				repository: "octo/app",
				repositoryId: 101,
				installationId: 1,
			}),
		],
	});
	return {
		runId: queued.runId,
		route: (query = "") =>
			routeProvider(
				new Request(`https://relay.example/ci/providers/route${query}`, {
					method: "POST",
					headers: { authorization: "Bearer workflow" },
				}),
				identity,
				{ ...transport, appRequest: (path) => transport.request(1, path) },
				{
					read: async () => ({ body: providers(), version: "1" }),
					write: async () => undefined,
				},
				async () => config,
				recorder(() => NOW_MS),
			),
	};
}

describe("a provider the relay picks for a workflow", () => {
	it("is recorded with why each other provider was not used", async () => {
		const events: RunnerRouteEvent[] = [];
		const { route, runId } = await providerRoute((nowMs) => ({
			journal: {
				record: async (event) => {
					events.push(event);
				},
			},
			node: "relay-1",
			nowMs,
		}));
		const answer = await route();
		expect(answer.status).toBe(200);
		const picked = await answer.json();
		expect(picked.provider).toBe("depot");
		expect(events).toMatchObject([
			{
				accountId: "acct-1",
				atMs: NOW_MS,
				mode: "provider",
				node: "relay-1",
				request: { repository: "octo/app", runId: BigInt(runId) },
				decision: {
					outcome: "routed",
					step: "depot",
					runner: picked.runner,
					skipped: [
						{ key: "blacksmith", reason: "not_configured" },
						{ key: "namespace", reason: "ranked_lower" },
						{ key: "warpbuild", reason: "not_configured" },
					],
				},
			},
		]);
	});

	it("is recorded each time it is asked, with what was asked", async () => {
		const { journal } = opened();
		const { route } = await providerRoute((nowMs) => ({
			journal,
			node: "relay-1",
			nowMs,
		}));
		expect((await route("?label=other")).status).toBe(409);
		expect((await route("?platform=linux-riscv")).status).toBe(409);
		expect((await route("?platform=linux-x64&provider=depot")).status).toBe(
			200,
		);
		const { entries } = await journalActivity(journal, "acct-1");
		expect(
			entries
				.map(({ job, outcome, why, passedOver }) => ({
					job,
					outcome,
					why: why.split(".")[0],
					depot: passedOver.filter((line) => line.startsWith("depot")),
				}))
				.sort((left, right) => left.job.localeCompare(right.job)),
		).toMatchObject([
			{
				job: "runner route (linux-riscv)",
				outcome: "none",
				depot: [],
			},
			{
				job: "runner route (linux-x64, depot)",
				outcome: "routed",
				depot: [],
			},
			{
				job: "runner route (linux-x64, other)",
				outcome: "none",
				depot: [
					"depot: the label is not one of its own (it has no runner with the requested label for linux-x64)",
				],
			},
		]);
	});

	it("is answered the same when the journal fails", async () => {
		const { route } = await providerRoute(() => ({
			journal: { record: () => Promise.reject(new Error("cache down")) },
			node: "relay-1",
		}));
		const answer = await route();
		expect(answer.status).toBe(200);
		expect(await answer.json()).toMatchObject({ provider: "depot" });
	});
});

describe("reading the decisions of a hosted relay", () => {
	it("answers /routes for the token's account only, and says what it does not store", async () => {
		const { journal, clock } = opened();
		const reserved = await reservedOnce();
		await journal.record(leaseRouteEvent(reserved, "relay-1"));
		await journal.record(
			leaseRouteEvent(
				{
					...reserved,
					lease: Object.assign(clone(LeaseSchema, reserved.lease), {
						id: "gone",
						repository: "Org/Disconnected",
					}),
				},
				"relay-1",
			),
		);
		const sim = new GithubSimulator();
		sims.push(sim);
		const reader = (accountId: string, installationId: number) =>
			createConnectedReadApi({
				authenticate: (authorization) =>
					authorization === undefined
						? undefined
						: {
								accountId,
								installationIds: [installationId],
								scopes: ["policy:read"],
							},
				connections: async () => [
					{
						accountId: "hobo-labs",
						installationId: 10,
						repository: "Org/Repo",
						public: false,
					},
				],
				github: simulatorTransport(sim),
				journal,
				nowMs: clock.now,
			});
		const read = (
			accountId: string,
			path: string,
			signedIn = true,
			installationId = 10,
		) =>
			reader(
				accountId,
				installationId,
			)(
				new Request(`https://relay.example/ci/accounts/self${path}`, {
					headers: signedIn ? { authorization: "Bearer reader" } : {},
				}),
			);
		const mine = await read("hobo-labs", "/routes?repository=Org/Repo");
		expect(await mine?.json()).toMatchObject({
			routes: [{ mode: "lease", node: "relay-1" }],
		});
		const all = await (await read("hobo-labs", "/routes"))?.json();
		expect(all.routes).toHaveLength(1);
		const unread = {
			code: "not-found",
			error: expect.stringContaining("this token can read no repository"),
		};
		const stranger = await read("other-co", "/routes");
		expect(stranger?.status).toBe(404);
		expect(await stranger?.json()).toEqual(unread);
		expect(
			(await read("other-co", "/routes?repository=Org/Repo"))?.status,
		).toBe(404);
		expect((await read("hobo-labs", "/routes", false))?.status).toBe(401);
		const elsewhere = await read("hobo-labs", "/routes", true, 11);
		expect(elsewhere?.status).toBe(404);
		expect(await elsewhere?.json()).toEqual(unread);
		expect(
			(await read("hobo-labs", "/runner-order?repository=Org/Repo", true, 11))
				?.status,
		).toBe(404);
		expect(await (await read("hobo-labs", "/runs"))?.json()).toMatchObject({
			code: "not-stored-here",
		});
	});
});
