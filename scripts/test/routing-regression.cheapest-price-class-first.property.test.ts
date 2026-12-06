import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { choosePool } from "../ci/pool-routing.mts";
import { pool, RUNS, SEED } from "./support/routing-regressions.ts";

it("HOB-23: never a dearer price class to save time; a free pool with a slot wins over a faster prepaid one", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 7200 }),
			fc.integer({ min: 0, max: 7200 }),
			fc.integer({ min: 1, max: 4 }),
			fc.integer({ min: 1, max: 4 }),
			fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
			(slow, fast, freeSlots, prepaidSlots, draw) => {
				const choice = choosePool(
					[
						pool(
							"blacksmith-2vcpu-ubuntu-2404",
							Math.min(fast, slow - 1),
							prepaidSlots,
							"prepaid",
						),
						pool("hobo-trunk", slow, freeSlots),
					],
					draw,
				);
				assert.equal(
					choice.kind === "pool" ? choice.pool.label : "",
					"hobo-trunk",
				);
			},
		),
		{ seed: SEED + 26, numRuns: RUNS },
	);
});
