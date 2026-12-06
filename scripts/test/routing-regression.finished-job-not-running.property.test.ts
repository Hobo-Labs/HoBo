import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { runningJobs } from "../ci/route-runner.mts";
import { jobArb, LABEL, RUNS, SEED } from "./support/routing-regressions.ts";

it("#3363: a finished job is never counted as running (no phantom in-flight drain)", () => {
	fc.assert(
		fc.property(fc.array(jobArb, { maxLength: 12 }), (jobs) => {
			const want = jobs.filter(
				(job) => job.startedAtMs !== undefined && job.finished !== true,
			).length;
			assert.equal(runningJobs(jobs, LABEL), want);
		}),
		{ seed: SEED + 4, numRuns: RUNS },
	);
});
