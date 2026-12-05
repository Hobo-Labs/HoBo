import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { choosePool, normalizeRouteRequest } from "../ci/pool-routing.mts";
import { HEALTHS, RUNS, SEED } from "./support/routing-regressions.ts";

it("4b6fabb07: a route or pin of boat is auto, and an unhealthy Boat is never chosen (merge groups pinned to failing Boat ref-* runners)", () => {
	assert.equal(normalizeRouteRequest("boat"), "auto");
	fc.assert(
		fc.property(
			fc.constantFrom(...HEALTHS.filter((h) => h !== "healthy")),
			fc.integer({ min: 1, max: 9 }),
			fc.integer({ min: 0, max: 3 }),
			fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
			(health, boatSlots, trunkSlots, draw) => {
				const choice = choosePool(
					[
						{
							id: "integration:boat",
							label: "boat",
							tier: "boat",
							health,
							freeSlots: boatSlots,
							reason: "",
						},
						{
							id: "fleet:hobo-trunk",
							label: "hobo-trunk",
							tier: "fleet",
							health: "healthy",
							freeSlots: trunkSlots,
							reason: "",
						},
					],
					draw,
				);
				assert.ok(choice.kind === "hosted" || choice.pool.label !== "boat");
			},
		),
		{ seed: SEED + 8, numRuns: RUNS },
	);
});
