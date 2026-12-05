import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { choosePool } from "../ci/pool-routing.mts";
import { RUNS, SEED } from "./support/routing-regressions.ts";

it("HOB-23: a label observed twice counts once, so no pool's share doubles", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 6 }),
			fc.integer({ min: 1, max: 6 }),
			(boat, trunk) => {
				const observations = [
					{
						id: "integration:boat",
						label: "boat",
						tier: "boat",
						health: "healthy" as const,
						freeSlots: boat,
						reason: "",
					},
					{
						id: "fleet:boat",
						label: "boat",
						tier: "fleet",
						health: "healthy" as const,
						freeSlots: boat,
						reason: "",
					},
					{
						id: "fleet:hobo-trunk",
						label: "hobo-trunk",
						tier: "fleet",
						health: "healthy" as const,
						freeSlots: trunk,
						reason: "",
					},
				];
				const total = boat + trunk;
				let boatTickets = 0;
				for (let ticket = 0; ticket < total; ticket += 1) {
					const choice = choosePool(observations, (ticket + 0.5) / total);
					assert.equal(choice.totalFreeSlots, total);
					if (choice.kind === "pool" && choice.pool.label === "boat")
						boatTickets += 1;
				}
				assert.equal(boatTickets, boat);
			},
		),
		{ seed: SEED + 12, numRuns: RUNS },
	);
});
