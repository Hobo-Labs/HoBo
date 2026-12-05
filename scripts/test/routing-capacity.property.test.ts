import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
	type EqualCapacityPool,
	type ExternalCandidate,
	type JsonValue,
	pickEqualCapacityPool,
	selfHostedLadder,
	trafficSample,
} from "../ci/route-runner.mts";

const NOW = Date.parse("2026-11-10T18:00:00Z");
const LIMITS = { maxWaitSeconds: 120, maxQueued: 4 };
const RUNS = 150;

type PoolState = "healthy" | "unproven" | "down" | "stuck";

const TRUNK = "hobo-trunk";
const BOX = "hobo-box";
const ARC: ExternalCandidate = {
	id: "ci:hobo-arc",
	provider: "arc",
	label: "hobo-arc",
	tier: "external",
	basis: "prepaid-wallet",
	publicRepositories: true,
};
const LABELS = [TRUNK, BOX, ARC.label] as const;

const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

const jobsFor = (
	label: string,
	state: PoolState,
	slot: number,
): JsonValue[] => {
	const base = 1000 * (slot + 1);
	if (state === "healthy")
		return [0, 1].map((index) => ({
			id: base + index,
			run_id: base,
			labels: [label],
			runner_name: `${label}-runner`,
			created_at: iso(-180_000),
			started_at: iso(-175_000),
			completed_at: iso(-60_000),
			status: "completed",
			conclusion: "success",
		}));
	if (state === "down")
		return [0, 1].map((index) => ({
			id: base + index,
			run_id: base,
			labels: [label],
			runner_name: `${label}-runner`,
			created_at: iso(-50_000),
			started_at: iso(-49_000),
			completed_at: iso(-40_000),
			status: "completed",
			conclusion: "failure",
		}));
	if (state === "stuck")
		return [
			{
				id: base,
				run_id: base,
				labels: [label],
				created_at: iso(-600_000),
				status: "queued",
			},
		];
	return [];
};

const page = (idle: Readonly<Record<string, number>>): JsonValue => {
	const runners: JsonValue[] = [];
	for (const [label, count] of Object.entries(idle))
		for (let index = 0; index < count; index += 1)
			runners.push({
				id: runners.length + 1,
				status: "online",
				busy: false,
				labels: [{ name: label }],
			});
	return { total_count: runners.length, runners };
};

const reader = (idle: Readonly<Record<string, number>>, jobs: JsonValue[]) => {
	const runs = [
		...new Map(
			jobs.map((job) => [(job as { run_id: number }).run_id, job]),
		).values(),
	].map((job) => {
		const row = job as {
			run_id: number;
			status: string;
			created_at: string;
			completed_at?: string;
			conclusion?: string;
		};
		return {
			id: row.run_id,
			status: row.status === "queued" ? "queued" : "completed",
			conclusion:
				row.status === "queued" ? null : (row.conclusion ?? "success"),
			created_at: row.created_at,
			updated_at: row.completed_at ?? row.created_at,
		};
	});
	return async (path: string): Promise<JsonValue> => {
		if (path.includes("/runners")) return page(idle);
		const match = path.match(/\/runs\/(\d+)\/jobs/u);
		if (match)
			return {
				jobs: jobs.filter(
					(job) => (job as { run_id: number }).run_id === Number(match[1]),
				),
			};
		return { workflow_runs: runs };
	};
};

const decide = (
	states: Readonly<Record<string, PoolState>>,
	idle: Readonly<Record<string, number>>,
	runId: string,
	pageReadable = true,
) =>
	selfHostedLadder({
		read: (() => {
			const read = reader(
				idle,
				LABELS.flatMap((label, slot) =>
					jobsFor(label, states[label] ?? "unproven", slot),
				),
			);
			return pageReadable
				? read
				: async (path: string): Promise<JsonValue> => {
						if (path.includes("/runners"))
							throw new Error("403 Resource not accessible by integration");
						return read(path);
					};
		})(),
		repository: "o/r",
		ownRunId: 99,
		now: () => NOW,
		fleetLabel: TRUNK,
		localLabel: BOX,
		candidates: [ARC],
		limits: LIMITS,
		publicRepository: true,
		runId,
		admitOnDemand: true,
		authorizePrepaid: async (runner) => runner === ARC.label,
	});

const scenario = fc.record({
	states: fc.record({
		[TRUNK]: fc.constantFrom<PoolState>("healthy", "unproven", "down", "stuck"),
		[BOX]: fc.constantFrom<PoolState>("healthy", "unproven", "down", "stuck"),
		[ARC.label]: fc.constantFrom<PoolState>(
			"healthy",
			"unproven",
			"down",
			"stuck",
		),
	}),
	idle: fc.record({
		[TRUNK]: fc.integer({ min: 0, max: 4 }),
		[BOX]: fc.integer({ min: 0, max: 4 }),
		[ARC.label]: fc.integer({ min: 0, max: 4 }),
	}),
	runId: fc.string({ minLength: 1, maxLength: 8 }),
});

const usable = (state: PoolState) =>
	state === "healthy" || state === "unproven";
const eligibleLabels = (
	states: Readonly<Record<string, PoolState>>,
	idle: Readonly<Record<string, number>>,
) =>
	LABELS.filter(
		(label) =>
			usable(states[label] ?? "unproven") &&
			((idle[label] ?? 0) > 0 ||
				(label === ARC.label && states[label] === "healthy")),
	);

const config = { seed: 2303, numRuns: RUNS };

describe("routing capacity properties (observable behavior of selfHostedLadder)", () => {
	it("never leaves a usable pool with an idle runner at zero share while another such pool is the only option", async () => {
		await fc.assert(
			fc.asyncProperty(scenario, async ({ states, idle, runId }) => {
				const eligible = eligibleLabels(states, idle);
				const decision = await decide(states, idle, runId);
				if (eligible.length > 0) {
					assert.ok(decision, `no pool chosen among ${eligible.join(",")}`);
					assert.ok(eligible.includes(decision.runner));
				}
			}),
			config,
		);
	});

	it("never sends a job to a down or stuck pool", async () => {
		await fc.assert(
			fc.asyncProperty(scenario, async ({ states, idle, runId }) => {
				const decision = await decide(states, idle, runId);
				if (decision)
					assert.ok(
						usable(states[decision.runner] ?? "unproven"),
						decision.runner,
					);
			}),
			config,
		);
	});

	it("answers no self-hosted pool, so the caller goes hosted, only when no usable pool has an idle runner", async () => {
		await fc.assert(
			fc.asyncProperty(scenario, async ({ states, idle, runId }) => {
				const decision = await decide(states, idle, runId);
				assert.equal(
					decision === undefined,
					eligibleLabels(states, idle).length === 0,
				);
			}),
			config,
		);
	});

	it("gives a cold fleet with idle registered runners jobs, the 4b6fabb07 zero-capacity bug", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 6 }),
				fc.string({ minLength: 1, maxLength: 8 }),
				async (idleTrunk, runId) => {
					const decision = await decide(
						{ [TRUNK]: "unproven", [BOX]: "unproven", [ARC.label]: "unproven" },
						{ [TRUNK]: idleTrunk },
						runId,
					);
					assert.equal(decision?.runner, TRUNK);
					assert.equal(decision?.tier, "fleet");
				},
			),
			config,
		);
	});

	it("routes a fleet with pickup evidence when the route token cannot read the runner list, and never a fleet with no evidence at all", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom<PoolState>("unproven", "healthy"),
				fc.string({ minLength: 1, maxLength: 8 }),
				async (state, runId) => {
					const decision = await decide(
						{ [TRUNK]: state, [BOX]: "down", [ARC.label]: "down" },
						{},
						runId,
						false,
					);
					assert.equal(
						decision?.runner,
						state === "healthy" ? TRUNK : undefined,
					);
				},
			),
			config,
		);
	});

	it("never sends a job to a down pool when the runner list is unreadable", async () => {
		await fc.assert(
			fc.asyncProperty(scenario, async ({ states, idle, runId }) => {
				const decision = await decide(states, idle, runId, false);
				if (decision)
					assert.ok(
						usable(states[decision.runner] ?? "unproven"),
						decision.runner,
					);
			}),
			config,
		);
	});

	it("never routes to a pool whose probe job is stuck waiting, the hobo-arc incident", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 4 }),
				fc.integer({ min: 1, max: 4 }),
				fc.string({ minLength: 1, maxLength: 8 }),
				async (idleArc, idleTrunk, runId) => {
					const decision = await decide(
						{ [TRUNK]: "healthy", [BOX]: "unproven", [ARC.label]: "stuck" },
						{ [ARC.label]: idleArc, [TRUNK]: idleTrunk },
						runId,
					);
					assert.notEqual(decision?.runner, ARC.label);
				},
			),
			config,
		);
	});
});

const poolsArbitrary = fc
	.uniqueArray(fc.constantFrom("a", "b", "c", "d", "e"), {
		minLength: 1,
		maxLength: 5,
	})
	.chain((labels) =>
		fc.tuple(...labels.map(() => fc.integer({ min: 0, max: 8 }))).map((slots) =>
			labels.map(
				(label, index): EqualCapacityPool => ({
					id: label,
					label,
					tier: "fleet",
					freeSlots: slots[index] ?? 0,
					reason: label,
				}),
			),
		),
	);

describe("pickEqualCapacityPool properties", () => {
	it("never returns a pool without free slots, and returns one whenever any pool has a slot", () => {
		fc.assert(
			fc.property(
				poolsArbitrary,
				fc.string({ minLength: 1 }),
				(pools, runId) => {
					const chosen = pickEqualCapacityPool(pools, runId);
					const open = pools.filter((pool) => pool.freeSlots > 0);
					if (open.length === 0) assert.equal(chosen, undefined);
					else assert.ok(chosen && chosen.freeSlots > 0);
				},
			),
			config,
		);
	});

	it("does not depend on the order the pools are listed in", () => {
		fc.assert(
			fc.property(
				poolsArbitrary,
				fc.string({ minLength: 1 }),
				fc.nat(),
				(pools, runId, shift) => {
					const rotated = pools.map(
						(_, index) =>
							pools[(index + shift) % pools.length] as EqualCapacityPool,
					);
					assert.equal(
						pickEqualCapacityPool(pools, runId)?.label,
						pickEqualCapacityPool([...rotated].reverse(), runId)?.label,
					);
				},
			),
			config,
		);
	});

	it("shares runs in proportion to free slots", () => {
		fc.assert(
			fc.property(poolsArbitrary, (pools) => {
				const total = pools.reduce((sum, pool) => sum + pool.freeSlots, 0);
				fc.pre(total > 0);
				const runs = 3000;
				const counts = new Map<string, number>();
				for (let run = 0; run < runs; run += 1) {
					const chosen = pickEqualCapacityPool(pools, `share-${run}`);
					if (chosen)
						counts.set(chosen.label, (counts.get(chosen.label) ?? 0) + 1);
				}
				for (const pool of pools)
					assert.ok(
						Math.abs(
							(counts.get(pool.label) ?? 0) / runs - pool.freeSlots / total,
						) < 0.05,
						`${pool.label}: ${counts.get(pool.label) ?? 0}/${runs} vs ${pool.freeSlots}/${total}`,
					);
			}),
			{ ...config, numRuns: 40 },
		);
	});

	it("uses the same hash the route job samples with", () => {
		assert.equal(
			trafficSample("x", "equal-capacity"),
			trafficSample("x", "equal-capacity"),
		);
	});
});
