import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import {
	labelLoad,
	poolHealth,
	type SeenJob,
	STALE_WAIT_SECONDS,
} from "../ci/route-runner.mts";
import {
	LABEL,
	LIMITS,
	NOW,
	RUNS,
	SEED,
} from "./support/routing-regressions.ts";

it("#1804: a job held past the stale horizon is not counted as waiting", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: STALE_WAIT_SECONDS, max: 30 * 24 * 3600 }),
			(ago) => {
				const job: SeenJob = {
					runId: 1,
					labels: [LABEL],
					createdAtMs: NOW - ago * 1000,
				};
				const load = labelLoad([job], LABEL, NOW);
				assert.equal(load.queued, 0);
				assert.equal(load.oldestWaitSeconds, 0);
				assert.equal(
					poolHealth([job], LABEL, NOW, LIMITS.maxWaitSeconds).stuckWaiting,
					0,
				);
			},
		),
		{ seed: SEED + 3, numRuns: RUNS },
	);
});
