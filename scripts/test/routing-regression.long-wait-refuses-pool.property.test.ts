import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { refusingJobs } from "../ci/route-runner.mts";
import { LIMITS, loadArb, RUNS, SEED } from "./support/routing-regressions.ts";

it("#1987: a job waiting past the limit refuses the pool, however few are queued", () => {
	fc.assert(
		fc.property(loadArb, (load) => {
			if (load.oldestWaitSeconds >= LIMITS.maxWaitSeconds)
				assert.equal(refusingJobs({ ...load, queued: 1 }, LIMITS), true);
		}),
		{ seed: SEED + 2, numRuns: RUNS },
	);
});
