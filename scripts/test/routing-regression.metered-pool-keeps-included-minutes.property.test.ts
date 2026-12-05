import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import {
	PREPAID_EVIDENCE_MAX_AGE_MS,
	selfHostedLadder,
} from "../ci/route-runner.mts";
import {
	BLACKSMITH,
	LIMITS,
	NOW,
	RUNS,
	readQueue,
	runnerPage,
	SEED,
} from "./support/routing-regressions.ts";

it("HOB-23: a metered pool (Blacksmith, Depot) never takes a job once the ledger shows no included minutes", async () => {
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
