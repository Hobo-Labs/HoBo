import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { type JsonValue, selfHostedLadder } from "../ci/route-runner.mts";
import {
	external,
	LIMITS,
	NOW,
	readQueue,
	runnerPage,
	SEED,
} from "./support/routing-regressions.ts";

it("#3391: a down pool is never chosen, however many idle runners it lists (Boat ref-* runners that fail at setup)", async () => {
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
					candidates: [external("boat", "boat")],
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
