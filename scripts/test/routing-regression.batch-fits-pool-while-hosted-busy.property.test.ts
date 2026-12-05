import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { BATCH_WAVE_LIMIT, selfHostedLadder } from "../ci/route-runner.mts";
import {
	LABEL,
	LIMITS,
	NOW,
	readQueue,
	runnerPage,
	SEED,
	timelyJobs,
} from "./support/routing-regressions.ts";

it("2026-12-05: a batch does not fill a small pool past the wave limit when GitHub-hosted is busy", async () => {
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
