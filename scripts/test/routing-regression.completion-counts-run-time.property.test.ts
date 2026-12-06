import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { choosePool, estimateCompletion } from "../ci/pool-routing.mts";
import { NOW, pool, RUNS, SEED } from "./support/routing-regressions.ts";

it("HOB-23: completion counts run time as well as start wait (A: 10 min start + 30 s run beats B: 30 s start + 60 min run)", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 4 }),
			fc.integer({ min: 1, max: 4 }),
			fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
			(slotsA, slotsB, draw) => {
				const estimate = (start: number, run: number, slots: number) =>
					estimateCompletion(
						{
							queueDepth: 0,
							freeSlots: slots,
							idleRunners: slots,
							pickupLatencySeconds: start,
							coldStartSeconds: 0,
							runSeconds: run,
							observedAtMs: NOW,
						},
						NOW,
					)?.seconds ?? Number.NaN;
				const a = estimate(600, 30, slotsA);
				const b = estimate(30, 3600, slotsB);
				assert.equal(a, 630);
				assert.equal(b, 3630);
				const choice = choosePool(
					[pool("A", a, slotsA), pool("B", b, slotsB)],
					draw,
				);
				assert.equal(choice.kind === "pool" ? choice.pool.label : "", "A");
			},
		),
		{ seed: SEED + 25, numRuns: RUNS },
	);
});
