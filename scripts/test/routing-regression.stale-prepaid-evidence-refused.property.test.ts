import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import {
	type ExternalCandidate,
	PREPAID_EVIDENCE_MAX_AGE_MS,
	prepaidVerdict,
} from "../ci/route-runner.mts";
import { external, NOW, RUNS, SEED } from "./support/routing-regressions.ts";

it("#3358: stale or exhausted prepaid evidence never admits a metered pool", async () => {
	const candidate: ExternalCandidate = {
		...external("boat", "boat"),
		basis: "prepaid-wallet",
	};
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 0, max: 10_000 }),
			fc.integer({ min: 0, max: 24 * 3600 * 1000 }),
			async (minutesRemaining, age) => {
				const verdict = await prepaidVerdict(candidate, {
					observe: async () => ({
						minutesRemaining,
						observedAtMs: NOW - age,
					}),
					now: () => NOW,
					publicRepository: true,
				});
				if (age > PREPAID_EVIDENCE_MAX_AGE_MS || minutesRemaining < 1)
					assert.equal(verdict.eligible, false);
			},
		),
		{ seed: SEED + 10, numRuns: RUNS },
	);
});
