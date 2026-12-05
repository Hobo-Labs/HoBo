import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
	choosePool,
	classifyPoolHealth,
	estimateCompletion,
	type HealthEvidence,
	JOB_MATCHERS,
	type PoolHealthState,
	type PoolObservation,
	pickJob,
	type QueuedJob,
	starvedWithCapacity,
} from "../ci/pool-routing.mts";
import {
	BATCH_WAVE_LIMIT,
	divertSaturatedPrBatch,
	type ExternalCandidate,
	FAILED_AT_START_LIMIT,
	isPublicCaller,
	type JsonValue,
	labelLoad,
	PREPAID_EVIDENCE_MAX_AGE_MS,
	parseRouteMode,
	poolHealth,
	prepaidVerdict,
	refusingJobs,
	runningJobs,
	type SeenJob,
	STALE_WAIT_SECONDS,
	selfHostedLadder,
	takingJobs,
} from "../ci/route-runner.mts";

const AGENT37_OVERFLOW_RUNNER_LABEL = "hobo-agent37";

import { authorizeObservedPools } from "../../packages/ci/core/src/pool-authorization.ts";
import { judgeRoutingSlip } from "../ci/runner-routing.mts";

const SEED = 2303;
const RUNS = 200;
const NOW = Date.parse("2026-12-03T16:00:00Z");
const LIMITS = { maxWaitSeconds: 120, maxQueued: 4 };
const LABEL = "hobo-trunk";
const HEALTHS: readonly PoolHealthState[] = [
	"healthy",
	"degraded",
	"unproven",
	"down",
];

const loadArb = fc.record({
	queued: fc.integer({ min: 0, max: 40 }),
	oldestWaitSeconds: fc.integer({ min: 0, max: 7200 }),
	recentPickups: fc.integer({ min: 0, max: 20 }),
	slowestRecentPickupSeconds: fc.integer({ min: 0, max: 7200 }),
});

const jobArb: fc.Arbitrary<SeenJob> = fc
	.record({
		createdAgo: fc.integer({ min: 0, max: 2 * 24 * 3600 }),
		startedAfter: fc.option(fc.integer({ min: 0, max: 3600 }), {
			nil: undefined,
		}),
		finished: fc.boolean(),
		failedAtStart: fc.boolean(),
	})
	.map(({ createdAgo, startedAfter, finished, failedAtStart }) => {
		const createdAtMs = NOW - createdAgo * 1000;
		const startedAtMs =
			startedAfter === undefined
				? undefined
				: Math.min(NOW, createdAtMs + startedAfter * 1000);
		const queued: SeenJob = { runId: 1, labels: [LABEL], createdAtMs };
		if (startedAtMs === undefined) return queued;
		const started: SeenJob = { ...queued, startedAtMs };
		const ended: SeenJob = finished ? { ...started, finished: true } : started;
		return failedAtStart ? { ...ended, failedAtStartMs: startedAtMs } : ended;
	});

const runnerPage = (
	...entries: readonly { label: string; idle: number }[]
): JsonValue => {
	const runners: JsonValue[] = [];
	for (const entry of entries)
		for (let index = 0; index < entry.idle; index += 1)
			runners.push({
				id: runners.length + 1,
				status: "online",
				busy: false,
				labels: [{ name: entry.label }],
			});
	return { total_count: runners.length, runners };
};

const timelyJobs = (labels: readonly string[], runId = 21): JsonValue[] =>
	labels.flatMap((label, at) =>
		[0, 1].map((index) => ({
			id: runId * 100 + at * 2 + index,
			run_id: runId,
			labels: [label],
			runner_name: `${label}-runner`,
			created_at: new Date(NOW - 180_000).toISOString(),
			started_at: new Date(NOW - 175_000).toISOString(),
			completed_at: new Date(NOW - 60_000).toISOString(),
			status: "completed",
			conclusion: "success",
		})),
	);

const readQueue = (page: JsonValue, jobs: readonly JsonValue[]) => {
	const runIds = [
		...new Set(jobs.map((job) => (job as { run_id: number }).run_id)),
	];
	const runs = runIds.map((id) => ({
		id,
		status: "completed",
		conclusion: "success",
		created_at: new Date(NOW - 180_000).toISOString(),
		updated_at: new Date(NOW - 60_000).toISOString(),
	}));
	return async (path: string): Promise<JsonValue> => {
		if (path.includes("/runners")) return page;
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

const external = (
	label: string,
	tier: ExternalCandidate["tier"] = "external",
): ExternalCandidate => ({
	id: `ci:${label}`,
	provider: "arc",
	label,
	tier,
	basis: "prepaid-host",
	publicRepositories: true,
});

describe("routing regressions, one property per fixed bug", () => {
	it("R01 #1824: a pool no runner was seen taking a job from is never taking jobs", () => {
		fc.assert(
			fc.property(loadArb, (load) => {
				if (load.recentPickups === 0)
					assert.equal(takingJobs(load, LIMITS), false);
			}),
			{ seed: SEED, numRuns: RUNS },
		);
	});

	it("R02 #1824: a pickup slower than the limit refuses the pool", () => {
		fc.assert(
			fc.property(loadArb, (load) => {
				if (load.slowestRecentPickupSeconds >= LIMITS.maxWaitSeconds)
					assert.equal(refusingJobs(load, LIMITS), true);
			}),
			{ seed: SEED + 1, numRuns: RUNS },
		);
	});

	it("R03 #1987: a job waiting past the limit refuses the pool, however few are queued", () => {
		fc.assert(
			fc.property(loadArb, (load) => {
				if (load.oldestWaitSeconds >= LIMITS.maxWaitSeconds)
					assert.equal(refusingJobs({ ...load, queued: 1 }, LIMITS), true);
			}),
			{ seed: SEED + 2, numRuns: RUNS },
		);
	});

	it("R04 #1804: a job held past the stale horizon is not counted as waiting", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: STALE_WAIT_SECONDS, max: 30 * 24 * 3600 }),
				(ago) => {
					const job: SeenJob = {
						runId: 1,
						labels: [LABEL],
						createdAtMs: NOW - ago * 1000,
					};
					const load = labelLoad([job], LABEL, NOW);
					assert.equal(load.queued, 0);
					assert.equal(load.oldestWaitSeconds, 0);
					assert.equal(
						poolHealth([job], LABEL, NOW, LIMITS.maxWaitSeconds).stuckWaiting,
						0,
					);
				},
			),
			{ seed: SEED + 3, numRuns: RUNS },
		);
	});

	it("R05 #3363: a finished job is never counted as running (no phantom in-flight drain)", () => {
		fc.assert(
			fc.property(fc.array(jobArb, { maxLength: 12 }), (jobs) => {
				const want = jobs.filter(
					(job) => job.startedAtMs !== undefined && job.finished !== true,
				).length;
				assert.equal(runningJobs(jobs, LABEL), want);
			}),
			{ seed: SEED + 4, numRuns: RUNS },
		);
	});

	it("R06 #3369: a pool with a job stuck past the limit is down", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: LIMITS.maxWaitSeconds, max: STALE_WAIT_SECONDS - 1 }),
				fc.array(jobArb, { maxLength: 6 }),
				(wait, others) => {
					const stuck: SeenJob = {
						runId: 2,
						labels: [LABEL],
						createdAtMs: NOW - wait * 1000,
					};
					assert.equal(
						poolHealth([...others, stuck], LABEL, NOW, LIMITS.maxWaitSeconds)
							.state,
						"down",
					);
				},
			),
			{ seed: SEED + 5, numRuns: RUNS },
		);
	});

	it("R07 #3391: a pool whose runners failed at start twice since its last sustained job is down (Boat ref-* setup failures)", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: FAILED_AT_START_LIMIT, max: 6 }),
				fc.integer({ min: 0, max: 4 }),
				(failures, timely) => {
					const jobs: SeenJob[] = [];
					for (let index = 0; index < timely; index += 1)
						jobs.push({
							runId: 3,
							labels: [LABEL],
							createdAtMs: NOW - 900_000,
							startedAtMs: NOW - 899_000,
							finished: true,
						});
					for (let index = 0; index < failures; index += 1)
						jobs.push({
							runId: 4,
							labels: [LABEL],
							createdAtMs: NOW - 60_000,
							startedAtMs: NOW - 59_000 + index,
							finished: true,
							failedAtStartMs: NOW - 50_000 + index,
						});
					assert.equal(
						poolHealth(jobs, LABEL, NOW, LIMITS.maxWaitSeconds).state,
						"down",
					);
				},
			),
			{ seed: SEED + 6, numRuns: RUNS },
		);
	});

	it("R08 #3391: a down pool is never chosen, however many idle runners it lists (Boat ref-* runners that fail at setup)", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 8 }),
				fc.integer({ min: 2, max: 4 }),
				fc.string(),
				async (idle, failures, runId) => {
					const failed: JsonValue[] = Array.from(
						{ length: failures },
						(_, index) => ({
							id: 900 + index,
							run_id: 90,
							labels: ["boat"],
							runner_name: "boat-ref-1",
							created_at: new Date(NOW - 50_000).toISOString(),
							started_at: new Date(NOW - 49_000).toISOString(),
							completed_at: new Date(NOW - 40_000).toISOString(),
							status: "completed",
							conclusion: "failure",
						}),
					);
					const decision = await selfHostedLadder({
						authorizePrepaid: async () => true,
						read: readQueue(runnerPage({ label: "boat", idle }), failed),
						repository: "o/r",
						ownRunId: 99,
						now: () => NOW,
						fleetLabel: undefined,
						candidates: [
							external(AGENT37_OVERFLOW_RUNNER_LABEL, "agent37"),
							external("boat", "boat"),
						],
						limits: LIMITS,
						publicRepository: true,
						runId,
						admitOnDemand: true,
					});
					assert.equal(decision, undefined);
				},
			),
			{ seed: SEED + 7, numRuns: 60 },
		);
	});

	it("R09 4b6fabb07: an obsolete boat route is refused, and an unhealthy Boat is never chosen (merge groups pinned to failing Boat ref-* runners)", () => {
		assert.throws(() => parseRouteMode("boat"), /unknown runner route/u);
		fc.assert(
			fc.property(
				fc.constantFrom(...HEALTHS.filter((h) => h !== "healthy")),
				fc.integer({ min: 1, max: 9 }),
				fc.integer({ min: 0, max: 3 }),
				fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
				(health, boatSlots, trunkSlots, draw) => {
					const choice = choosePool(
						[
							{
								id: "integration:boat",
								label: "boat",
								tier: "boat",
								health,
								freeSlots: boatSlots,
								reason: "",
							},
							{
								id: "fleet:hobo-trunk",
								label: "hobo-trunk",
								tier: "fleet",
								health: "healthy",
								freeSlots: trunkSlots,
								reason: "",
							},
						],
						draw,
					);
					assert.ok(choice.kind === "hosted" || choice.pool.label !== "boat");
				},
			),
			{ seed: SEED + 8, numRuns: RUNS },
		);
	});

	it("R10 #3358: never GitHub-hosted while a pool has capacity, and a proven pool first", async () => {
		const labels = ["arc-a", "arc-b", "hobo-agent37"] as const;
		await fc.assert(
			fc.asyncProperty(
				fc.subarray([...labels], { minLength: 1 }),
				fc.array(fc.integer({ min: 0, max: 3 }), {
					minLength: 3,
					maxLength: 3,
				}),
				fc.string(),
				async (healthy, idle, runId) => {
					const page = runnerPage(
						...labels.map((label, i) => ({ label, idle: idle[i] ?? 0 })),
					);
					const decision = await selfHostedLadder({
						authorizePrepaid: async () => true,
						read: readQueue(page, timelyJobs(healthy)),
						repository: "o/r",
						ownRunId: 99,
						now: () => NOW,
						fleetLabel: undefined,
						candidates: labels.map((label) => external(label)),
						limits: LIMITS,
						publicRepository: true,
						runId,
						admitOnDemand: true,
					});
					assert.notEqual(decision, undefined);
					const proven = labels.filter(
						(label, i) => healthy.includes(label) || (idle[i] ?? 0) > 0,
					);
					if (decision)
						assert.ok(
							proven.includes(decision.runner as (typeof labels)[number]),
						);
				},
			),
			{ seed: SEED + 9, numRuns: 60 },
		);
	});

	it("R11 #3358: stale or exhausted prepaid evidence never admits a metered pool", async () => {
		const candidate: ExternalCandidate = {
			...external("boat", "boat"),
			basis: "prepaid-wallet",
		};
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 10_000 }),
				fc.integer({ min: 0, max: 24 * 3600 * 1000 }),
				async (minutesRemaining, age) => {
					const verdict = await prepaidVerdict(candidate, {
						observe: async () => ({
							minutesRemaining,
							observedAtMs: NOW - age,
						}),
						now: () => NOW,
						publicRepository: true,
					});
					if (age > PREPAID_EVIDENCE_MAX_AGE_MS || minutesRemaining < 1)
						assert.equal(verdict.eligible, false);
				},
			),
			{ seed: SEED + 10, numRuns: RUNS },
		);
	});

	it("R12 #1972: an expired routing slip never decides (the slip-expired fallback)", () => {
		const text = readFileSync(
			"packages/providers/ci/gh-actions/data-models/fixtures/valid/routing-slip.json",
			"utf8",
		);
		const issued = Date.parse("2026-11-13T16:00:00.000Z");
		const labels = new Set([
			"hobo",
			"hobo-trunk",
			"hobo-local-host",
			"ubuntu-24.04",
		]);
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 30 * 24 * 3600 * 1000 }),
				(after) => {
					const judgement = judgeRoutingSlip(text, {
						repository: "Hobo-Labs/HoBo",
						nowMs: issued + 600_000 + after,
						labels,
					});
					assert.equal(judgement.ok, false);
					if (!judgement.ok) assert.equal(judgement.why, "expired");
				},
			),
			{ seed: SEED + 11, numRuns: RUNS },
		);
	});

	it("R13 HOB-23: a label observed twice counts once, so no pool's share doubles", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 6 }),
				fc.integer({ min: 1, max: 6 }),
				(boat, trunk) => {
					const observations = [
						{
							id: "integration:boat",
							label: "boat",
							tier: "boat",
							health: "healthy" as const,
							freeSlots: boat,
							reason: "",
						},
						{
							id: "fleet:boat",
							label: "boat",
							tier: "fleet",
							health: "healthy" as const,
							freeSlots: boat,
							reason: "",
						},
						{
							id: "fleet:hobo-trunk",
							label: "hobo-trunk",
							tier: "fleet",
							health: "healthy" as const,
							freeSlots: trunk,
							reason: "",
						},
					];
					const total = boat + trunk;
					let boatTickets = 0;
					for (let ticket = 0; ticket < total; ticket += 1) {
						const choice = choosePool(observations, (ticket + 0.5) / total);
						assert.equal(choice.totalFreeSlots, total);
						if (choice.kind === "pool" && choice.pool.label === "boat")
							boatTickets += 1;
					}
					assert.equal(boatTickets, boat);
				},
			),
			{ seed: SEED + 12, numRuns: RUNS },
		);
	});

	it("R14 HOB-23: a healthy pool listed both as a fleet peer and as an external candidate is not double-weighted by the ladder", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 4 }),
				fc.integer({ min: 1, max: 4 }),
				async (hobo, trunk) => {
					const page = runnerPage(
						{ label: "hobo", idle: hobo },
						{ label: LABEL, idle: trunk },
					);
					const read = readQueue(page, timelyJobs(["hobo", LABEL]));
					let hoboPicks = 0;
					const runs = 400;
					for (let index = 0; index < runs; index += 1) {
						const decision = await selfHostedLadder({
							authorizePrepaid: async () => true,
							read,
							repository: "o/r",
							ownRunId: 99,
							now: () => NOW,
							fleetLabel: LABEL,
							peerPools: [{ label: "hobo", tier: "fleet" }],
							candidates: [external("hobo", "fleet")],
							limits: LIMITS,
							publicRepository: true,
							runId: `share-${index}`,
							admitOnDemand: true,
						});
						assert.match(
							decision?.reason ?? "",
							new RegExp(`of ${hobo + trunk} free slot`, "u"),
						);
						if (decision?.runner === "hobo") hoboPicks += 1;
					}
					assert.ok(Math.abs(hoboPicks / runs - hobo / (hobo + trunk)) < 0.12);
				},
			),
			{ seed: SEED + 13, numRuns: 8 },
		);
	});

	const coldFleet = (runId: string, idle: Readonly<Record<string, number>>) =>
		selfHostedLadder({
			authorizePrepaid: async () => true,
			read: readQueue(
				runnerPage(
					...Object.entries(idle).map(([label, count]) => ({
						label,
						idle: count,
					})),
				),
				[],
			),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: LABEL,
			localLabel: "hobo-local-host",
			peerPools: [
				{ label: "hobo", tier: "fleet" },
				{ label: "hobo-agent37", tier: "agent37" },
			],
			candidates: [
				external(AGENT37_OVERFLOW_RUNNER_LABEL, "agent37"),
				external("boat", "boat"),
			],
			limits: LIMITS,
			publicRepository: true,
			runId,
			admitOnDemand: true,
		});

	it("R15 #3466 (4b6fabb07): never all GitHub-hosted while a quiet fleet has idle registered runners (merge groups all on ubuntu-24.04)", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					[LABEL]: fc.integer({ min: 0, max: 3 }),
					"hobo-local-host": fc.integer({ min: 0, max: 3 }),
					hobo: fc.integer({ min: 0, max: 3 }),
					"hobo-agent37": fc.integer({ min: 0, max: 3 }),
				}),
				fc.string(),
				async (idle, runId) => {
					fc.pre(Object.values(idle).some((count) => count > 0));
					const decision = await coldFleet(runId, idle);
					assert.notEqual(
						decision,
						undefined,
						"a quiet fleet with idle runners went to GitHub-hosted",
					);
					assert.ok(
						((idle as Record<string, number>)[decision?.runner ?? ""] ?? 0) > 0,
						`${decision?.runner} has no idle runner`,
					);
				},
			),
			{ seed: SEED + 14, numRuns: 80 },
		);
	});

	it("R16 #3466 (4b6fabb07): hobo-trunk and the local box each get a share of a quiet fleet", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 3 }),
				fc.integer({ min: 1, max: 3 }),
				async (trunk, box) => {
					const seen = new Map<string, number>();
					const runs = 300;
					for (let index = 0; index < runs; index += 1) {
						const decision = await coldFleet(`cold-${index}`, {
							[LABEL]: trunk,
							"hobo-local-host": box,
						});
						seen.set(
							decision?.runner ?? "hosted",
							(seen.get(decision?.runner ?? "hosted") ?? 0) + 1,
						);
					}
					assert.equal(seen.get("hosted"), undefined);
					for (const [label, slots] of [
						[LABEL, trunk],
						["hobo-local-host", box],
					] as const) {
						const share = (seen.get(label) ?? 0) / runs;
						assert.ok(share > 0, `${label} got no share`);
						assert.ok(
							Math.abs(share - slots / (trunk + box)) < 0.12,
							`${label}: ${share}`,
						);
					}
				},
			),
			{ seed: SEED + 15, numRuns: 6 },
		);
	});

	it("R17 HOB-23: a saturated PR batch's diversion has no priority order within a price class; free pools first, then every idle prepaid pool gets a share", async () => {
		const labels = {
			fleet: "hobo",
			trunk: LABEL,
			local: "hobo-local-host",
			github: "ubuntu-24.04",
			box: "hobo-box",
		};
		const divert = async (hobo: number, overflow: number, boat: number) => {
			const read = readQueue(
				runnerPage(
					{ label: "hobo", idle: hobo },
					{ label: AGENT37_OVERFLOW_RUNNER_LABEL, idle: overflow },
					{ label: "boat", idle: boat },
				),
				[],
			);
			const seen = new Map<string, number>();
			for (let index = 0; index < 240; index += 1) {
				const decision = await divertSaturatedPrBatch({
					authorizePrepaid: async () => true,
					read,
					repository: "o/r",
					ownRunId: 99,
					labels,
					fleetLabel: "hobo",
					localEnrolled: false,
					trunkLend: false,
					limits: LIMITS,
					now: () => NOW,
					sleep: async () => {},
					candidates: [
						external(AGENT37_OVERFLOW_RUNNER_LABEL, "agent37"),
						external("boat", "boat"),
					],
					publicRepository: true,
					runId: `batch-${index}`,
				});
				const runner = decision?.runner ?? "hosted";
				seen.set(runner, (seen.get(runner) ?? 0) + 1);
			}
			return seen;
		};
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 3 }),
				fc.integer({ min: 1, max: 3 }),
				fc.integer({ min: 1, max: 3 }),
				async (hobo, overflow, boat) => {
					const free = await divert(hobo, overflow, boat);
					assert.deepEqual([...free], [["hobo", 240]]);
					const seen = await divert(0, overflow, boat);
					for (const [label, slots] of [
						[AGENT37_OVERFLOW_RUNNER_LABEL, overflow],
						["boat", boat],
					] as const) {
						const share = (seen.get(label) ?? 0) / 240;
						assert.ok(
							share > 0,
							`${label} got no share: ${JSON.stringify([...seen])}`,
						);
						assert.ok(
							Math.abs(share - slots / (overflow + boat)) < 0.15,
							`${label}: ${share} vs ${slots / (overflow + boat)}`,
						);
					}
					assert.equal(seen.get("hosted"), undefined);
				},
			),
			{ seed: SEED + 16, numRuns: 6 },
		);
	});

	it("R33 #3492: an undeclared paid pool never enters the batch decision", async () => {
		const decision = await divertSaturatedPrBatch({
			read: readQueue(runnerPage({ label: "hobo-agent37", idle: 1 }), []),
			repository: "o/r",
			ownRunId: 99,
			labels: {
				fleet: "hobo",
				trunk: LABEL,
				local: "hobo-local-host",
				github: "ubuntu-24.04",
				box: "hobo-box",
			},
			fleetLabel: "hobo",
			localEnrolled: false,
			trunkLend: false,
			limits: LIMITS,
			now: () => NOW,
			sleep: async () => {},
			candidates: [],
			authorizePrepaid: async () => true,
			publicRepository: true,
		});
		assert.equal(decision, undefined);
	});

	it("R18 4b6fabb07: an unreadable runner page never zeroes the pools; hobo and hobo-trunk still take jobs", async () => {
		const unauthorized = async (path: string): Promise<JsonValue> => {
			if (path.includes("/runners"))
				throw new Error("403 Resource not accessible");
			return readQueue(runnerPage(), timelyJobs([LABEL, "hobo"]))(path);
		};
		await fc.assert(
			fc.asyncProperty(fc.string(), async (runId) => {
				const decision = await selfHostedLadder({
					authorizePrepaid: async () => true,
					read: unauthorized,
					repository: "o/r",
					ownRunId: 99,
					now: () => NOW,
					fleetLabel: LABEL,
					peerPools: [{ label: "hobo", tier: "fleet" }],
					candidates: [],
					limits: LIMITS,
					publicRepository: true,
					runId,
					admitOnDemand: true,
				});
				assert.ok(
					decision !== undefined,
					"went GitHub-hosted with healthy pools",
				);
				assert.ok([LABEL, "hobo"].includes(decision.runner));
			}),
			{ seed: SEED + 17, numRuns: 40 },
		);
	});

	it("R19 HOB-23: a job name with quotes, pipes and regex characters never makes the matcher match nothing (the unescaped jq test() in local-runner.sh)", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-r19-"));
		try {
			fc.assert(
				fc.property(
					fc
						.string({ minLength: 1, maxLength: 24 })
						.filter(
							(name) =>
								!JOB_MATCHERS.local.excludeNames.some((fragment) =>
									name.toLowerCase().includes(fragment.toLowerCase()),
								),
						),
					fc.integer({ min: 45, max: 31 * 60 }),
					(name, age) => {
						const job: QueuedJob = {
							id: 1,
							name,
							labels: ["ubuntu-24.04"],
							createdAtMs: NOW - age * 1000,
						};
						assert.equal(pickJob([job], JOB_MATCHERS.local, NOW)?.id, 1);
					},
				),
				{ seed: SEED + 19, numRuns: 200 },
			);
			const jobs = Array.from({ length: 148 }, (_, index) =>
				JSON.stringify({
					id: index + 1,
					name: `job "${index}" | emulator? (a|b)`.replace("emulator", "unit"),
					labels: ["ubuntu-24.04"],
					created_at: new Date(NOW - 31 * 60 * 1000).toISOString(),
					event: "pull_request",
				}),
			);
			const file = join(dir, "jobs.ndjson");
			writeFileSync(file, `${jobs.join("\n")}\n`);
			const out = execFileSync(
				"bash",
				[
					"-c",
					`node --import tsx scripts/ci/pick-job.mts pick --matcher local --now-ms ${NOW} < "$1"`,
					"bash",
					file,
				],
				{ encoding: "utf8" },
			);
			assert.notEqual(out.trim(), "", "148 queued jobs and the pick was empty");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("R20 HOB-23: a pool with capacity and eligible queued work for two ticks raises STARVED_WITH_CAPACITY instead of idling silently", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 6 }),
				fc.integer({ min: 1, max: 200 }),
				fc.integer({ min: 2, max: 50 }),
				(freeSlots, eligibleJobs, ticksWithoutLaunch) => {
					assert.equal(
						starvedWithCapacity({
							freeSlots,
							eligibleJobs,
							ticksWithoutLaunch,
						}),
						true,
					);
				},
			),
			{ seed: SEED + 20, numRuns: 100 },
		);
		const cli = spawnSync(
			"node",
			[
				"--import",
				"tsx",
				"scripts/ci/pick-job.mts",
				"starved",
				"--free",
				"2",
				"--eligible",
				"148",
				"--ticks",
				"2",
			],
			{ encoding: "utf8" },
		);
		assert.equal(cli.status, 3);
		assert.match(cli.stderr, /STARVED_WITH_CAPACITY/u);
	});
	const BLACKSMITH: ExternalCandidate = {
		id: "integration:blacksmith",
		provider: "blacksmith",
		label: "blacksmith-2vcpu-ubuntu-2404",
		tier: "external",
		basis: "metered",
		publicRepositories: true,
		concurrency: 4,
		includedMinutesPerMonth: 3000,
	};

	it("R21 HOB-23: a metered pool (Blacksmith, Depot) never takes a job once the ledger shows no included minutes", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 5 }),
				fc.integer({ min: 0, max: 2 * PREPAID_EVIDENCE_MAX_AGE_MS }),
				fc.string(),
				async (minutesRemaining, age, runId) => {
					const decision = await selfHostedLadder({
						authorizePrepaid: async () => true,
						read: readQueue(runnerPage(), []),
						repository: "o/r",
						ownRunId: 99,
						now: () => NOW,
						fleetLabel: undefined,
						candidates: [BLACKSMITH],
						limits: LIMITS,
						publicRepository: true,
						observePrepaid: async () => ({
							minutesRemaining,
							observedAtMs: NOW - age,
							lastPickupAtMs: NOW - 3_600_000,
						}),
						runId,
						admitOnDemand: true,
					});
					const within =
						minutesRemaining >= 1 && age <= PREPAID_EVIDENCE_MAX_AGE_MS;
					assert.equal(
						decision?.runner,
						within ? BLACKSMITH.label : undefined,
						`${minutesRemaining} minute(s), ledger ${age} ms old`,
					);
				},
			),
			{ seed: SEED + 21, numRuns: RUNS },
		);
	});

	const evidenceArb: fc.Arbitrary<HealthEvidence> = fc.record({
		timelyPickups: fc.integer({ min: 0, max: 6 }),
		slowPickups: fc.integer({ min: 0, max: 6 }),
		abandoned: fc.integer({ min: 0, max: 3 }),
		abandonedSinceLastPickup: fc.boolean(),
		stuckWaiting: fc.integer({ min: 0, max: 3 }),
		refusedSinceLastSustained: fc.integer({ min: 0, max: 3 }),
		queueReadable: fc.boolean(),
		ledger: fc.constantFrom("minutes", "empty", "stale", undefined),
	});

	it("R22 HOB-23: a pool whose start cap is exhausted (a job stuck past the limit, as Boat refused new runners) gets no traffic however many idle runners it lists", () => {
		fc.assert(
			fc.property(
				evidenceArb,
				fc.integer({ min: 1, max: 6 }),
				fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
				(evidence, listed, draw) => {
					const verdict = classifyPoolHealth({
						...evidence,
						stuckWaiting: Math.max(1, evidence.stuckWaiting),
					});
					assert.equal(verdict.state, "down");
					const choice = choosePool(
						[
							{
								id: "boat",
								label: "boat",
								tier: "boat",
								health: verdict.state,
								freeSlots: listed,
								idleOnPage: listed,
								trafficShare: verdict.trafficShare,
								reason: "boat",
							},
						],
						draw,
					);
					assert.equal(choice.kind, "hosted");
				},
			),
			{ seed: SEED + 22, numRuns: RUNS },
		);
	});

	it("R23 HOB-23: a job that failed at runner setup is not a pickup, so Boat ref-* setup failures never make a pool healthy", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 4 }),
				fc.integer({ min: 5, max: 100 }),
				(failures, waited) => {
					const jobs: SeenJob[] = Array.from(
						{ length: failures },
						(_, index) => {
							const startedAtMs = NOW - (index + 1) * 60_000;
							return {
								runId: index + 1,
								labels: ["boat"],
								createdAtMs: startedAtMs - waited * 1000,
								startedAtMs,
								finished: true,
								failedAtStartMs: startedAtMs,
							};
						},
					);
					const health = poolHealth(jobs, "boat", NOW, 120);
					assert.equal(health.timelyPickups, 0);
					assert.notEqual(health.state, "healthy");
				},
			),
			{ seed: SEED + 23, numRuns: RUNS },
		);
	});

	it("R24 HOB-23: an unreadable job queue or a stale ledger is down, never assignable", () => {
		fc.assert(
			fc.property(evidenceArb, (evidence) => {
				assert.equal(
					classifyPoolHealth({ ...evidence, queueReadable: false }).state,
					"down",
				);
				assert.equal(
					classifyPoolHealth({ ...evidence, ledger: "stale" }).state,
					"down",
				);
			}),
			{ seed: SEED + 24, numRuns: RUNS },
		);
	});

	const pool = (
		label: string,
		seconds: number,
		freeSlots: number,
		priceClass: "free" | "prepaid" = "free",
	): PoolObservation<string> => ({
		id: label,
		label,
		tier: "fleet",
		health: "healthy",
		freeSlots,
		reason: label,
		priceClass,
		completion: { seconds, fresh: true },
	});

	it("R25 HOB-23: completion counts run time as well as start wait (A: 10 min start + 30 s run beats B: 30 s start + 60 min run)", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 4 }),
				fc.integer({ min: 1, max: 4 }),
				fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
				(slotsA, slotsB, draw) => {
					const estimate = (start: number, run: number, slots: number) =>
						estimateCompletion(
							{
								queueDepth: 0,
								freeSlots: slots,
								idleRunners: slots,
								pickupLatencySeconds: start,
								coldStartSeconds: 0,
								runSeconds: run,
								observedAtMs: NOW,
							},
							NOW,
						)?.seconds ?? Number.NaN;
					const a = estimate(600, 30, slotsA);
					const b = estimate(30, 3600, slotsB);
					assert.equal(a, 630);
					assert.equal(b, 3630);
					const choice = choosePool(
						[pool("A", a, slotsA), pool("B", b, slotsB)],
						draw,
					);
					assert.equal(choice.kind === "pool" ? choice.pool.label : "", "A");
				},
			),
			{ seed: SEED + 25, numRuns: RUNS },
		);
	});

	it("R26 HOB-23: never a dearer price class to save time; a free pool with a slot wins over a faster prepaid one", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 7200 }),
				fc.integer({ min: 0, max: 7200 }),
				fc.integer({ min: 1, max: 4 }),
				fc.integer({ min: 1, max: 4 }),
				fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
				(slow, fast, freeSlots, prepaidSlots, draw) => {
					const choice = choosePool(
						[
							pool(
								"blacksmith-2vcpu-ubuntu-2404",
								Math.min(fast, slow - 1),
								prepaidSlots,
								"prepaid",
							),
							pool("hobo-trunk", slow, freeSlots),
						],
						draw,
					);
					assert.equal(
						choice.kind === "pool" ? choice.pool.label : "",
						"hobo-trunk",
					);
				},
			),
			{ seed: SEED + 26, numRuns: RUNS },
		);
	});

	it("R27 #3487: a batch does not fill a small pool past the wave limit when hosted capacity is idle", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 4 }),
				fc.integer({ min: 1, max: 8 }),
				async (slots, excess) => {
					const decision = await selfHostedLadder({
						authorizePrepaid: async () => true,
						read: readQueue(
							runnerPage({ label: LABEL, idle: slots }),
							timelyJobs([LABEL]),
						),
						repository: "o/r",
						ownRunId: 99,
						now: () => NOW,
						fleetLabel: LABEL,
						candidates: [],
						limits: LIMITS,
						publicRepository: true,
						batch: {
							jobs: slots * BATCH_WAVE_LIMIT + excess,
							idleAlternative: true,
						},
					});
					assert.equal(decision, undefined);
				},
			),
			{ seed: SEED + 27, numRuns: 30 },
		);
	});
	it("R32 #3492: paid pools need a claim bound to the selected runner", async () => {
		const pool = {
			id: "agent",
			label: "agent",
			tier: "agent37",
			priceClass: "prepaid" as const,
			health: "healthy" as const,
			freeSlots: 2,
			reason: "available",
		};
		for (const claim of [
			undefined,
			async () => false,
			async () => {
				throw new Error("unavailable");
			},
		]) {
			const [result] = await authorizeObservedPools([pool], claim);
			assert.equal(result?.freeSlots, 0);
			assert.equal(result?.health, "down");
		}
		const [funded] = await authorizeObservedPools(
			[pool],
			async (label) => label === "agent",
		);
		assert.equal(funded?.freeSlots, 2);
	});

	it("R28 #3501: a throttled repository read falls back to the event's own repository evidence instead of failing the route", async () => {
		const repository = {
			full_name: "Hobo-Labs/HoBo",
			id: 1274791462,
			owner: { id: 344805935 },
			disabled: false,
			archived: false,
		};
		const env = {
			GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
			GITHUB_REPOSITORY_ID: "1274791462",
			GITHUB_REPOSITORY_OWNER_ID: "344805935",
			GITHUB_TOKEN: "token",
		};
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(403, 429),
				fc.boolean(),
				async (status, isPublic) => {
					const payload = {
						repository: {
							...repository,
							private: !isPublic,
							visibility: isPublic ? "public" : "private",
						},
					};
					const verdict = await isPublicCaller(
						env,
						async () => new Response(null, { status }),
						payload,
					);
					assert.equal(verdict, isPublic);
				},
			),
			{ seed: SEED + 28, numRuns: 20 },
		);
		assert.equal(
			await isPublicCaller(
				env,
				async () => new Response(null, { status: 500 }),
				{ repository: { ...repository, private: false, visibility: "public" } },
			),
			false,
		);
	});

	it("R29 #3488: a saturated PR batch does not claim a busy pool's already claimed slot", async () => {
		const jobs: JsonValue[] = [
			...timelyJobs(["hobo", "boat"]),
			{
				id: 21099,
				run_id: 21,
				labels: ["hobo"],
				created_at: new Date(NOW - 30_000).toISOString(),
				status: "queued",
			},
		];
		const decision = await divertSaturatedPrBatch({
			read: readQueue(
				runnerPage({ label: "hobo", idle: 1 }, { label: "boat", idle: 1 }),
				jobs,
			),
			repository: "o/r",
			ownRunId: 99,
			labels: {
				fleet: "hobo",
				trunk: LABEL,
				local: "hobo-local-host",
				github: "ubuntu-24.04",
				box: "hobo-box",
			},
			fleetLabel: "hobo",
			localEnrolled: false,
			trunkLend: false,
			limits: LIMITS,
			now: () => NOW,
			sleep: async () => {},
			candidates: [external("boat", "boat")],
			publicRepository: true,
			runId: "claimed-slot",
			authorizePrepaid: async () => true,
		});
		assert.equal(decision?.runner, "boat");
	});

	it("R30 #3488: an unreadable fleet page and no pickup never prove fleet capacity", async () => {
		const decision = await divertSaturatedPrBatch({
			read: readQueue(
				{ message: "runner page unavailable" },
				timelyJobs(["boat"]),
			),
			repository: "o/r",
			ownRunId: 99,
			labels: {
				fleet: "hobo",
				trunk: LABEL,
				local: "hobo-local-host",
				github: "ubuntu-24.04",
				box: "hobo-box",
			},
			fleetLabel: "hobo",
			localEnrolled: false,
			trunkLend: false,
			limits: LIMITS,
			now: () => NOW,
			sleep: async () => {},
			candidates: [],
			publicRepository: true,
			runId: "no-pickup",
		});
		assert.equal(decision, undefined);
	});

	it("R31 2026-12-05: a batch does not fill a small pool past the wave limit when GitHub-hosted is busy", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 4 }),
				fc.integer({ min: 1, max: 8 }),
				fc.boolean(),
				async (slots, excess, idleAlternative) => {
					const decision = await selfHostedLadder({
						read: readQueue(
							runnerPage({ label: LABEL, idle: slots }),
							timelyJobs([LABEL]),
						),
						repository: "o/r",
						ownRunId: 99,
						now: () => NOW,
						fleetLabel: LABEL,
						candidates: [],
						limits: LIMITS,
						publicRepository: true,
						admitOnDemand: !idleAlternative,
						batch: {
							jobs: slots * BATCH_WAVE_LIMIT + excess,
							idleAlternative,
						},
					});
					assert.equal(decision, undefined);
				},
			),
			{ seed: SEED + 31, numRuns: 30 },
		);
	});
});
