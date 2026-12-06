import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { refusingJobs } from "../ci/route-runner.mts";
import { LIMITS, loadArb, RUNS, SEED } from "./support/routing-regressions.ts";

it("#1824: a pickup slower than the limit refuses the pool", () => {
	fc.assert(
		fc.property(loadArb, (load) => {
			if (load.slowestRecentPickupSeconds >= LIMITS.maxWaitSeconds)
				assert.equal(refusingJobs(load, LIMITS), true);
		}),
		{ seed: SEED + 1, numRuns: RUNS },
	);
});
