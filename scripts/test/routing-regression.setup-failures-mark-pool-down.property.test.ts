import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import {
	FAILED_AT_START_LIMIT,
	poolHealth,
	type SeenJob,
} from "../ci/route-runner.mts";
import {
	LABEL,
	LIMITS,
	NOW,
	RUNS,
	SEED,
} from "./support/routing-regressions.ts";

it("#3391: a pool whose runners failed at start twice since its last sustained job is down (Boat ref-* setup failures)", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: FAILED_AT_START_LIMIT, max: 6 }),
			fc.integer({ min: 0, max: 4 }),
			(failures, timely) => {
				const jobs: SeenJob[] = [];
				for (let index = 0; index < timely; index += 1)
					jobs.push({
						runId: 3,
						labels: [LABEL],
						createdAtMs: NOW - 900_000,
						startedAtMs: NOW - 899_000,
						finished: true,
					});
				for (let index = 0; index < failures; index += 1)
					jobs.push({
						runId: 4,
						labels: [LABEL],
						createdAtMs: NOW - 60_000,
						startedAtMs: NOW - 59_000 + index,
						finished: true,
						failedAtStartMs: NOW - 50_000 + index,
					});
				assert.equal(
					poolHealth(jobs, LABEL, NOW, LIMITS.maxWaitSeconds).state,
					"down",
				);
			},
		),
		{ seed: SEED + 6, numRuns: RUNS },
	);
});
