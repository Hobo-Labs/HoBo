import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import { MIN_AGE_MS, main, type QueueRun } from "../ci/merge-queue-reaper.mts";

const NOW = Date.parse("2026-12-20T05:00:00Z");
const MINUTE = 60_000;

type Fate = "queued" | "closed" | "removed" | "requeued";

type Entry = Readonly<{
	pull: number;
	runId: number;
	ageMs: number;
	fate: Fate;
	listed: boolean;
	earlierRemoval: boolean;
	earlierRun: boolean;
	laterMs: number;
}>;

const iso = (ms: number) => new Date(ms).toISOString();
const branchOf = (pull: number, salt: number) =>
	`gh-readonly-queue/main/pr-${pull}-${(pull * 7919 + salt).toString(16).padStart(12, "0")}`;
const startOf = (entry: Entry) => NOW - entry.ageMs;
const departed = (entry: Entry) => entry.fate === "closed" || entry.ageMs > 0;

const entries = fc
	.uniqueArray(fc.integer({ min: 1000, max: 9999 }), {
		minLength: 1,
		maxLength: 8,
	})
	.chain((pulls) =>
		fc.tuple(
			...pulls.map((pull, index) =>
				fc.record({
					pull: fc.constant(pull),
					runId: fc.constant(500 + index),
					ageMs: fc.integer({ min: 0, max: 60 * MINUTE }),
					fate: fc.constantFrom<Fate>(
						"queued",
						"closed",
						"removed",
						"requeued",
					),
					listed: fc.boolean(),
					earlierRemoval: fc.boolean(),
					earlierRun: fc.boolean(),
					laterMs: fc.integer({ min: 1_000, max: 10 * MINUTE }),
				}),
			),
		),
	);

const pendingRun = (entry: Entry): QueueRun => ({
	id: entry.runId,
	branch: branchOf(entry.pull, 0),
	createdAt: iso(startOf(entry)),
	workflow: "HoBo CI Fabric",
});

const runJson = (id: number, branch: string, createdAt: string) => ({
	id,
	event: "merge_group",
	head_branch: branch,
	created_at: createdAt,
	name: "HoBo CI Fabric",
});

function world(all: readonly Entry[]): typeof fetch {
	const byPull = new Map(all.map((entry) => [entry.pull, entry]));
	const pending = all.map((entry) => {
		const run = pendingRun(entry);
		return runJson(run.id, run.branch, run.createdAt);
	});
	const recent = all.flatMap((entry) => [
		...(entry.fate === "requeued"
			? [
					runJson(
						entry.runId + 1000,
						branchOf(entry.pull, 1),
						iso(Math.min(startOf(entry) + entry.laterMs, NOW)),
					),
				]
			: []),
		...(entry.earlierRun
			? [
					runJson(
						entry.runId + 2000,
						branchOf(entry.pull, 2),
						iso(startOf(entry) - entry.laterMs),
					),
				]
			: []),
	]);
	return async (input, init) => {
		const url = String(input);
		if (init?.method === "POST") return new Response("", { status: 202 });
		if (url.includes("/git/matching-refs/"))
			return Response.json(
				all
					.filter((entry) => entry.listed)
					.map((entry) => ({ ref: `refs/heads/${branchOf(entry.pull, 0)}` })),
			);
		const pull = /\/(?:pulls|issues)\/(\d+)(?:\/|$|\?)/u.exec(url)?.[1];
		const entry = pull ? byPull.get(Number(pull)) : undefined;
		if (entry && url.includes(`/pulls/${entry.pull}`))
			return Response.json({
				state: entry.fate === "closed" ? "closed" : "open",
			});
		if (entry && url.includes(`/issues/${entry.pull}/events`))
			return Response.json([
				...(entry.earlierRemoval
					? [
							{
								event: "removed_from_merge_queue",
								created_at: iso(startOf(entry) - entry.laterMs),
							},
						]
					: []),
				...(entry.fate === "removed"
					? [
							{
								event: "removed_from_merge_queue",
								created_at: iso(Math.min(startOf(entry) + entry.laterMs, NOW)),
							},
						]
					: []),
			]);
		if (url.includes("status=queued&") && url.endsWith("page=1"))
			return Response.json({ workflow_runs: pending });
		if (!url.includes("status="))
			return Response.json({ workflow_runs: [...pending, ...recent] });
		return Response.json({ workflow_runs: [] });
	};
}

async function cancelledBy(
	all: readonly Entry[],
): Promise<ReadonlyMap<number, number>> {
	const fetcher = world(all);
	const cancelled = new Map<number, number>();
	let now = NOW;
	await main(
		{
			GITHUB_TOKEN: "token",
			GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
			MERGE_QUEUE_REAPER_DRY_RUN: "false",
		},
		async (input, init) => {
			const id = /\/actions\/runs\/(\d+)\/force-cancel$/u.exec(
				String(input),
			)?.[1];
			if (init?.method === "POST" && id) cancelled.set(Number(id), now);
			return fetcher(input, init);
		},
		() => NOW,
		() => undefined,
		async (ms) => {
			now += ms;
		},
	);
	return cancelled;
}

describe("the reaper over any sequence of queue states", () => {
	it("never cancels a run whose entry is still queued, however stale the ref listing", async () => {
		await fc.assert(
			fc.asyncProperty(entries, async (all) => {
				const cancelled = await cancelledBy(all);
				for (const entry of all)
					if (entry.fate === "queued")
						assert.ok(
							!cancelled.has(entry.runId),
							`cancelled the run of #${entry.pull}, which is still queued`,
						);
			}),
			{ numRuns: 300 },
		);
	});

	it("cancels every run whose entry has left the queue, even when a stale ref still lists its branch", async () => {
		await fc.assert(
			fc.asyncProperty(entries, async (all) => {
				const cancelled = await cancelledBy(all);
				for (const entry of all)
					if (entry.fate !== "queued" && departed(entry))
						assert.ok(
							cancelled.has(entry.runId),
							`kept the run of #${entry.pull}, whose entry ${entry.fate}`,
						);
			}),
			{ numRuns: 300 },
		);
	});

	it("never cancels a run before it reaches the minimum age", async () => {
		await fc.assert(
			fc.asyncProperty(entries, async (all) => {
				const cancelled = await cancelledBy(all);
				for (const entry of all) {
					const at = cancelled.get(entry.runId);
					if (at !== undefined) assert.ok(at - startOf(entry) >= MIN_AGE_MS);
				}
			}),
			{ numRuns: 300 },
		);
	});

	it("generates stale ref listings in both directions, so the properties above cover them", () => {
		const occurs = (stale: (entry: Entry) => boolean) =>
			fc.check(
				fc.property(entries, (all) => !all.some(stale)),
				{ numRuns: 300 },
			).failed;
		const old = (entry: Entry) => entry.ageMs >= MIN_AGE_MS;
		assert.equal(
			occurs((entry) => entry.fate === "queued" && !entry.listed && old(entry)),
			true,
		);
		assert.equal(
			occurs((entry) => entry.fate !== "queued" && entry.listed && old(entry)),
			true,
		);
	});
});
