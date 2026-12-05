import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { coldFleet, LABEL, SEED } from "./support/routing-regressions.ts";

it("#3466 (4b6fabb07): never all GitHub-hosted while a quiet fleet has idle registered runners (merge groups all on ubuntu-24.04)", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				[LABEL]: fc.integer({ min: 0, max: 3 }),
				"hobo-local-host": fc.integer({ min: 0, max: 3 }),
				hobo: fc.integer({ min: 0, max: 3 }),
				"hobo-agent37": fc.integer({ min: 0, max: 3 }),
			}),
			fc.string(),
			async (idle, runId) => {
				fc.pre(Object.values(idle).some((count) => count > 0));
				const decision = await coldFleet(runId, idle);
				assert.notEqual(
					decision,
					undefined,
					"a quiet fleet with idle runners went to GitHub-hosted",
				);
				assert.ok(
					((idle as Record<string, number>)[decision?.runner ?? ""] ?? 0) > 0,
					`${decision?.runner} has no idle runner`,
				);
			},
		),
		{ seed: SEED + 14, numRuns: 80 },
	);
});
