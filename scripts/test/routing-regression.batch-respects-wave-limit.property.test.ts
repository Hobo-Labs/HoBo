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

it("#3487: a batch does not fill a small pool past the wave limit when hosted capacity is idle", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 1, max: 4 }),
			fc.integer({ min: 1, max: 8 }),
			async (slots, excess) => {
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
