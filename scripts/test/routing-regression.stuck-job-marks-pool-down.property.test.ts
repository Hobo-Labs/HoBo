import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import {
	poolHealth,
	type SeenJob,
	STALE_WAIT_SECONDS,
} from "../ci/route-runner.mts";
import {
	jobArb,
	LABEL,
	LIMITS,
	NOW,
	RUNS,
	SEED,
} from "./support/routing-regressions.ts";

it("#3369: a pool with a job stuck past the limit is down", () => {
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
