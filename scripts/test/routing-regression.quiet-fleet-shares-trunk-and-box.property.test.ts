import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { coldFleet, LABEL, SEED } from "./support/routing-regressions.ts";

it("#3466 (4b6fabb07): hobo-trunk and the local box each get a share of a quiet fleet", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 1, max: 3 }),
			fc.integer({ min: 1, max: 3 }),
			async (trunk, box) => {
				const seen = new Map<string, number>();
				const runs = 300;
				for (let index = 0; index < runs; index += 1) {
					const decision = await coldFleet(`cold-${index}`, {
						[LABEL]: trunk,
						"hobo-local-host": box,
					});
					seen.set(
						decision?.runner ?? "hosted",
						(seen.get(decision?.runner ?? "hosted") ?? 0) + 1,
					);
				}
				assert.equal(seen.get("hosted"), undefined);
				for (const [label, slots] of [
					[LABEL, trunk],
					["hobo-local-host", box],
				] as const) {
					const share = (seen.get(label) ?? 0) / runs;
					assert.ok(share > 0, `${label} got no share`);
					assert.ok(
						Math.abs(share - slots / (trunk + box)) < 0.12,
						`${label}: ${share}`,
					);
				}
			},
		),
		{ seed: SEED + 15, numRuns: 6 },
	);
});
