import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { choosePool, classifyPoolHealth } from "../ci/pool-routing.mts";
import { evidenceArb, RUNS, SEED } from "./support/routing-regressions.ts";

it("HOB-23: a pool whose start cap is exhausted (a job stuck past the limit, as Boat refused new runners) gets no traffic however many idle runners it lists", () => {
	fc.assert(
		fc.property(
			evidenceArb,
			fc.integer({ min: 1, max: 6 }),
			fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
			(evidence, listed, draw) => {
				const verdict = classifyPoolHealth({
					...evidence,
					stuckWaiting: Math.max(1, evidence.stuckWaiting),
				});
				assert.equal(verdict.state, "down");
				const choice = choosePool(
					[
						{
							id: "boat",
							label: "boat",
							tier: "boat",
							health: verdict.state,
							freeSlots: listed,
							idleOnPage: listed,
							trafficShare: verdict.trafficShare,
							reason: "boat",
						},
					],
					draw,
				);
				assert.equal(choice.kind, "hosted");
			},
		),
		{ seed: SEED + 22, numRuns: RUNS },
	);
});
