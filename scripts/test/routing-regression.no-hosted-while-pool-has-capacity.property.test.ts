import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { selfHostedLadder } from "../ci/route-runner.mts";
import {
	external,
	LIMITS,
	NOW,
	readQueue,
	runnerPage,
	SEED,
	timelyJobs,
} from "./support/routing-regressions.ts";

it("#3358: never GitHub-hosted while a pool has capacity, and a proven pool first", async () => {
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
