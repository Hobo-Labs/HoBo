import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { selfHostedLadder } from "../ci/route-runner.mts";
import {
	external,
	LABEL,
	LIMITS,
	NOW,
	readQueue,
	runnerPage,
	SEED,
	timelyJobs,
} from "./support/routing-regressions.ts";

it("HOB-23: a healthy pool listed both as a fleet peer and as an external candidate is not double-weighted by the ladder", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 1, max: 4 }),
			fc.integer({ min: 1, max: 4 }),
			async (hobo, trunk) => {
				const page = runnerPage(
					{ label: "hobo", idle: hobo },
					{ label: LABEL, idle: trunk },
				);
				const read = readQueue(page, timelyJobs(["hobo", LABEL]));
				let hoboPicks = 0;
				const runs = 400;
				for (let index = 0; index < runs; index += 1) {
					const decision = await selfHostedLadder({
						read,
						repository: "o/r",
						ownRunId: 99,
						now: () => NOW,
						fleetLabel: LABEL,
						peerPools: [{ label: "hobo", tier: "fleet" }],
						candidates: [external("hobo", "fleet")],
						limits: LIMITS,
						publicRepository: true,
						runId: `share-${index}`,
						admitOnDemand: true,
					});
					assert.match(
						decision?.reason ?? "",
						new RegExp(`of ${hobo + trunk} free slot`, "u"),
					);
					if (decision?.runner === "hobo") hoboPicks += 1;
				}
				assert.ok(Math.abs(hoboPicks / runs - hobo / (hobo + trunk)) < 0.12);
			},
		),
		{ seed: SEED + 13, numRuns: 8 },
	);
});
