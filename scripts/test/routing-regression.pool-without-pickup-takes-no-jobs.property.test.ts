import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { takingJobs } from "../ci/route-runner.mts";
import { LIMITS, loadArb, RUNS, SEED } from "./support/routing-regressions.ts";

it("#1824: a pool no runner was seen taking a job from is never taking jobs", () => {
	fc.assert(
		fc.property(loadArb, (load) => {
			if (load.recentPickups === 0)
				assert.equal(takingJobs(load, LIMITS), false);
		}),
		{ seed: SEED, numRuns: RUNS },
	);
});
