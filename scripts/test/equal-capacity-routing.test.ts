import assert from "node:assert/strict";
import { describe, it } from "node:test";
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

const pool = (
	label: string,
	freeSlots: number,
	id = label,
	tier: EqualCapacityPool["tier"] = "fleet",
): EqualCapacityPool => ({
	id,
	label,
	tier,
	freeSlots,
	reason: `${label} has ${freeSlots}`,
});

const expectedWeighted = (
	runId: string,
	ordered: readonly EqualCapacityPool[],
): string | undefined => {
	const eligible = ordered.filter((entry) => entry.freeSlots > 0);
	if (eligible.length === 0) return undefined;
	const total = eligible.reduce((sum, entry) => sum + entry.freeSlots, 0);
	let ticket = Math.floor(trafficSample(runId, "equal-capacity") * total);
	if (ticket >= total) ticket = total - 1;
	let seen = 0;
	for (const entry of eligible) {
		seen += entry.freeSlots;
		if (ticket < seen) return entry.label;
	}
	return eligible.at(-1)?.label;
};

describe("pickEqualCapacityPool", () => {
	it("returns undefined when every pool has zero free slots", () => {
		assert.equal(
			pickEqualCapacityPool(
				[pool("boat", 0), pool("hobo-trunk", 0), pool("hobo-agent37", 0)],
				"1",
			),
			undefined,
		);
	});

	it("picks the only pool with free slots, regardless of input order", () => {
		const variants = [
			[pool("boat", 0), pool("hobo-trunk", 2), pool("hobo-agent37", 0)],
			[pool("hobo-agent37", 0), pool("boat", 0), pool("hobo-trunk", 2)],
			[pool("hobo-trunk", 2), pool("boat", 0)],
		];
		for (const pools of variants)
			assert.equal(pickEqualCapacityPool(pools, "run-1")?.label, "hobo-trunk");
	});

	it("matches a capacity-weighted ticket on a stable label order", () => {
		const pools = [
			pool("boat", 2),
			pool("hobo-trunk", 6),
			pool("hobo-agent37", 2),
		];
		const ordered = [...pools].sort((left, right) =>
			left.label < right.label ? -1 : left.label > right.label ? 1 : 0,
		);
		for (const runId of ["1", "2", "99", "abc", "run-400", "r-7", "r-8"]) {
			const want = expectedWeighted(runId, ordered);
			assert.equal(pickEqualCapacityPool(pools, runId)?.label, want);
			assert.equal(
				pickEqualCapacityPool([...pools].reverse(), runId)?.label,
				want,
			);
		}
	});

	it("treats equal weights fairly across run ids instead of a fixed order", () => {
		const pools = [
			pool("boat", 1),
			pool("hobo-trunk", 1),
			pool("hobo-local-host", 1),
			pool("hobo-agent37", 1),
		];
		const seen = new Set<string>();
		for (let index = 0; index < 200; index += 1) {
			const chosen = pickEqualCapacityPool(pools, `spread-${index}`);
			if (chosen) seen.add(chosen.label);
		}
		assert.deepEqual([...seen].sort(), [
			"boat",
			"hobo-agent37",
			"hobo-local-host",
			"hobo-trunk",
		]);
	});
});

const runnerPage = (
	...entries: readonly { label: string; idle: number; busy?: number }[]
): JsonValue => {
	const runners: JsonValue[] = [];
	for (const entry of entries) {
		for (let index = 0; index < entry.idle; index += 1)
			runners.push({
				id: runners.length + 1,
				status: "online",
				busy: false,
				labels: [{ name: entry.label }],
			});
		for (let index = 0; index < (entry.busy ?? 0); index += 1)
			runners.push({
				id: runners.length + 1,
				status: "online",
				busy: true,
				labels: [{ name: entry.label }],
			});
	}
	return { total_count: runners.length, runners };
};

const timelyJobs = (labels: readonly string[]) => {
	const jobs: JsonValue[] = [];
	const runId = 21;
	let jobId = 20;
	for (const label of labels) {
		for (let index = 0; index < 2; index += 1) {
			jobId += 1;
			jobs.push({
				id: jobId,
				run_id: runId,
				labels: [label],
				runner_name: `${label}-runner`,
				created_at: new Date(NOW - 180_000).toISOString(),
				started_at: new Date(NOW - 175_000).toISOString(),
				completed_at: new Date(NOW - 60_000).toISOString(),
				status: "completed",
				conclusion: "success",
			});
		}
	}
	return {
		jobs,
		runs: [
			{
				id: runId,
				status: "completed",
				conclusion: "success",
				created_at: new Date(NOW - 180_000).toISOString(),
				updated_at: new Date(NOW - 60_000).toISOString(),
			},
		],
	};
};

const failedAtStart = (
	label: string,
	count: number,
	baseId = 90,
	runId = 90,
): JsonValue[] =>
	Array.from({ length: count }, (_, index) => ({
		id: baseId + index,
		run_id: runId,
		labels: [label],
		runner_name: `${label}-runner`,
		created_at: new Date(NOW - 50_000).toISOString(),
		started_at: new Date(NOW - 49_000).toISOString(),
		completed_at: new Date(NOW - 40_000).toISOString(),
		status: "completed",
		conclusion: "failure",
	}));

const readQueue = (page: JsonValue, jobs: readonly JsonValue[]) => {
	const runs = jobs.map((job) => {
		const row = job as {
			run_id: number;
			created_at?: string;
			completed_at?: string;
			conclusion?: string;
		};
		return {
			id: row.run_id,
			status: "completed",
			conclusion: row.conclusion ?? "success",
			created_at: row.created_at ?? new Date(NOW - 180_000).toISOString(),
			updated_at: row.completed_at ?? new Date(NOW - 60_000).toISOString(),
		};
	});
	return async (path: string): Promise<JsonValue> => {
		if (path.includes("/runners")) return page;
		const jobMatch = path.match(/\/runs\/(\d+)\/jobs/u);
		if (jobMatch) {
			const runId = Number(jobMatch[1]);
			return {
				jobs: jobs.filter((job) => {
					const row = job as { run_id: number };
					return row.run_id === runId;
				}),
			};
		}
		return { workflow_runs: runs };
	};
};

const boat: ExternalCandidate = {
	id: "integration:boat",
	provider: "boat",
	label: "boat",
	tier: "boat",
	basis: "prepaid-wallet",
	publicRepositories: true,
};

const agent37: ExternalCandidate = {
	id: "ci:hobo-agent37",
	provider: "agent37",
	label: "hobo-agent37",
	tier: "agent37",
	basis: "prepaid-wallet",
	publicRepositories: true,
	concurrency: 8,
};

describe("equal-capacity self-hosted selection", () => {
	it("gives a down pool zero share, and lets a registered idle pool with no pickup record yet take jobs", async () => {
		const jobs = [
			...timelyJobs(["hobo-trunk"]).jobs,
			...failedAtStart("boat", 2),
		];
		const downBoat = await selfHostedLadder({
			read: readQueue(
				runnerPage(
					{ label: "hobo-trunk", idle: 1 },
					{ label: "boat", idle: 4 },
				),
				jobs,
			),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat],
			limits: LIMITS,
			publicRepository: true,
			runId: "down",
			admitOnDemand: true,
		});
		assert.equal(downBoat?.runner, "hobo-trunk");
		assert.equal(downBoat?.tier, "fleet");
		assert.match(downBoat?.reason ?? "", /capacity chose hobo-trunk/u);

		const noRecord = await selfHostedLadder({
			read: readQueue(runnerPage({ label: "hobo-trunk", idle: 3 }), []),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat],
			limits: LIMITS,
			publicRepository: true,
			runId: "unproven",
			admitOnDemand: true,
		});
		assert.equal(noRecord?.runner, "hobo-trunk");
		assert.match(noRecord?.reason ?? "", /3 idle runner/u);

		const noRunners = await selfHostedLadder({
			read: readQueue(runnerPage(), []),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat],
			limits: LIMITS,
			publicRepository: true,
			runId: "none",
		});
		assert.equal(noRunners, undefined);
	});

	it("does not stall when Boat is down if another healthy pool has slots", async () => {
		const healthy = timelyJobs(["hobo-trunk"]);
		const jobs = [...healthy.jobs, ...failedAtStart("boat", 2)];
		const decision = await selfHostedLadder({
			read: readQueue(
				runnerPage(
					{ label: "hobo-trunk", idle: 2 },
					{ label: "boat", idle: 3 },
				),
				jobs,
			),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat],
			limits: LIMITS,
			publicRepository: true,
			runId: "boat-down",
			admitOnDemand: true,
		});
		assert.equal(decision?.runner, "hobo-trunk");
		assert.notEqual(decision?.runner, "boat");
	});

	it("returns no pool when every registered pool is down, including Boat", async () => {
		const jobs = [
			...failedAtStart("boat", 2, 90, 80),
			...failedAtStart("hobo-trunk", 2, 92, 80),
			...failedAtStart("hobo-agent37", 2, 94, 80),
		];
		const decision = await selfHostedLadder({
			read: readQueue(
				runnerPage(
					{ label: "hobo-trunk", idle: 2 },
					{ label: "boat", idle: 2 },
					{ label: "hobo-agent37", idle: 2 },
				),
				jobs,
			),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat, agent37],
			limits: LIMITS,
			publicRepository: true,
			runId: "all-down",
			admitOnDemand: true,
		});
		assert.equal(decision, undefined);
	});

	it("scores the free pools as equals by free slots, and the prepaid pools (Agent37, Boat) as equals only when no free pool has a slot", async () => {
		const labels = ["hobo-trunk", "hobo-local-host", "hobo-agent37", "boat"];
		const { jobs } = timelyJobs(labels);
		const sweep = async (freeIdle: number) => {
			const page = runnerPage(
				{ label: "hobo-trunk", idle: freeIdle },
				{ label: "hobo-local-host", idle: freeIdle },
				{ label: "hobo-agent37", idle: 1 },
				{ label: "boat", idle: 1 },
			);
			const seen = new Set<string>();
			for (let index = 0; index < 80; index += 1) {
				const decision = await selfHostedLadder({
					read: readQueue(page, jobs),
					repository: "o/r",
					ownRunId: 99,
					now: () => NOW,
					fleetLabel: "hobo-trunk",
					localLabel: "hobo-local-host",
					candidates: [boat, agent37],
					limits: LIMITS,
					publicRepository: true,
					runId: `equal-${index}`,
					admitOnDemand: true,
				});
				assert.ok(decision, `equal-${index} chose nothing`);
				seen.add(decision.runner);
				assert.match(decision.reason, /capacity chose /u);
			}
			return [...seen].sort();
		};
		assert.deepEqual(await sweep(1), ["hobo-local-host", "hobo-trunk"]);
		assert.deepEqual(await sweep(0), ["boat", "hobo-agent37"]);
	});

	it("does not let input order prefer Boat when another healthy pool has the same slots", async () => {
		const { jobs } = timelyJobs(["hobo-trunk", "boat"]);
		const page = runnerPage(
			{ label: "hobo-trunk", idle: 2 },
			{ label: "boat", idle: 2 },
		);
		const first = await selfHostedLadder({
			read: readQueue(page, jobs),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat],
			limits: LIMITS,
			publicRepository: true,
			runId: "order-a",
			admitOnDemand: true,
		});
		const second = await selfHostedLadder({
			read: readQueue(
				runnerPage(
					{ label: "boat", idle: 2 },
					{ label: "hobo-trunk", idle: 2 },
				),
				jobs,
			),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat],
			limits: LIMITS,
			publicRepository: true,
			runId: "order-a",
			admitOnDemand: true,
		});
		assert.equal(first?.runner, second?.runner);
	});
});
