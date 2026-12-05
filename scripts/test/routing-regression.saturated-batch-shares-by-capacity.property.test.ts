import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { divertSaturatedPrBatch } from "../ci/route-runner.mts";

const AGENT37_OVERFLOW_RUNNER_LABEL = "hobo-agent37";

import {
	external,
	LABEL,
	LIMITS,
	NOW,
	readQueue,
	runnerPage,
	SEED,
} from "./support/routing-regressions.ts";

it("HOB-23: a saturated PR batch's diversion has no priority order within a price class; free pools first, then every idle prepaid pool gets a share", async () => {
	const labels = {
		fleet: "hobo",
		trunk: LABEL,
		local: "hobo-local-host",
		github: "ubuntu-24.04",
		box: "hobo-box",
	};
	const divert = async (hobo: number, overflow: number, boat: number) => {
		const read = readQueue(
			runnerPage(
				{ label: "hobo", idle: hobo },
				{ label: AGENT37_OVERFLOW_RUNNER_LABEL, idle: overflow },
				{ label: "boat", idle: boat },
			),
			[],
		);
		const seen = new Map<string, number>();
		for (let index = 0; index < 240; index += 1) {
			const decision = await divertSaturatedPrBatch({
				authorizePrepaid: async () => true,
				read,
				repository: "o/r",
				ownRunId: 99,
				labels,
				fleetLabel: "hobo",
				localEnrolled: false,
				trunkLend: false,
				limits: LIMITS,
				now: () => NOW,
				sleep: async () => {},
				candidates: [
					external(AGENT37_OVERFLOW_RUNNER_LABEL, "agent37"),
					external("boat", "boat"),
				],
				publicRepository: true,
				runId: `batch-${index}`,
			});
			const runner = decision?.runner ?? "hosted";
			seen.set(runner, (seen.get(runner) ?? 0) + 1);
		}
		return seen;
	};
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 1, max: 3 }),
			fc.integer({ min: 1, max: 3 }),
			fc.integer({ min: 1, max: 3 }),
			async (hobo, overflow, boat) => {
				const free = await divert(hobo, overflow, boat);
				assert.deepEqual([...free], [["hobo", 240]]);
				const seen = await divert(0, overflow, boat);
				for (const [label, slots] of [
					[AGENT37_OVERFLOW_RUNNER_LABEL, overflow],
					["boat", boat],
				] as const) {
					const share = (seen.get(label) ?? 0) / 240;
					assert.ok(
						share > 0,
						`${label} got no share: ${JSON.stringify([...seen])}`,
					);
					assert.ok(
						Math.abs(share - slots / (overflow + boat)) < 0.15,
						`${label}: ${share} vs ${slots / (overflow + boat)}`,
					);
				}
				assert.equal(seen.get("hosted"), undefined);
			},
		),
		{ seed: SEED + 16, numRuns: 6 },
	);
});
