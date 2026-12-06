import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { poolHealth, type SeenJob } from "../ci/route-runner.mts";
import { NOW, RUNS, SEED } from "./support/routing-regressions.ts";

it("HOB-23: a job that failed at runner setup is not a pickup, so Boat ref-* setup failures never make a pool healthy", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 4 }),
			fc.integer({ min: 5, max: 100 }),
			(failures, waited) => {
				const jobs: SeenJob[] = Array.from({ length: failures }, (_, index) => {
					const startedAtMs = NOW - (index + 1) * 60_000;
					return {
						runId: index + 1,
						labels: ["boat"],
						createdAtMs: startedAtMs - waited * 1000,
						startedAtMs,
						finished: true,
						failedAtStartMs: startedAtMs,
					};
				});
				const health = poolHealth(jobs, "boat", NOW, 120);
				assert.equal(health.timelyPickups, 0);
				assert.notEqual(health.state, "healthy");
			},
		),
		{ seed: SEED + 23, numRuns: RUNS },
	);
});
