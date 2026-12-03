import { describe, expect, it } from "vitest";

import {
	composeTrailWithRecipes,
	defineTrail,
	evaluateCanTrail,
	identityContinuousTrail,
	orderTrailSteps,
	PLATFORM_RECIPES,
	stepChecksum,
	TrailHistoryStore,
	TrailRunner,
} from "../src/index.js";

describe("HoBo Trails", () => {
	it("defineTrail validates composition and rejects secrets", () => {
		const trail = defineTrail({
			id: "app.demo",
			version: "1.0.0",
			steps: [
				{
					id: "a",
					kind: "schema",
					schema: { mode: "versioned-sql", version: "1" },
				},
				{ id: "b", kind: "validation", dependsOn: ["a"], oracleId: "x" },
			],
		});
		expect(trail.contentHash.startsWith("sha256:")).toBe(true);
		expect(orderTrailSteps(trail.steps).map((s) => s.id)).toEqual(["a", "b"]);
		expect(() =>
			defineTrail({
				id: "bad",
				version: "1",
				steps: [
					{
						id: "s",
						kind: "custom",
						description: "password=supersecret",
					},
				],
			}),
		).toThrow(/secret/);
	});

	it("can-trail dry-run offline for identity continuous", () => {
		const trail = identityContinuousTrail();
		const can = evaluateCanTrail({
			trail,
			dualOracleReady: true,
			policyAllows: true,
		});
		expect(can.ok).toBe(true);
		expect(can.dimension).toBe("can-trail");
		expect(can.evidence.bindleConfigRequired).toBe(false);
		expect(can.evidence.identityContinuous).toBe(true);
		expect(can.evidence.dryRun).toBe(true);
	});

	it("history baseline and repair", () => {
		const store = new TrailHistoryStore();
		const checksum = stepChecksum({ id: "s1" });
		store.baseline({
			trailId: "t",
			trailVersion: "1",
			stepId: "s1",
			target: "prod",
			tenant: "acme",
			checksum,
			appliedAt: new Date().toISOString(),
		});
		expect(store.isApplied("t", "s1", "prod", "acme")).toBe(true);
		const repaired = store.repair({
			trailId: "t",
			trailVersion: "1",
			stepId: "s1",
			target: "prod",
			tenant: "acme",
			checksum: stepChecksum({ id: "s1", fixed: true }),
			appliedAt: new Date().toISOString(),
		});
		expect(repaired.status).toBe("repaired");
	});

	it("composeTrailWithRecipes expands platform recipes", () => {
		const trail = defineTrail({
			id: "x",
			version: "1",
			recipeList: [PLATFORM_RECIPES.IdentityContinuous],
			steps: [],
		});
		const composed = composeTrailWithRecipes(trail);
		expect(composed.steps.some((s) => s.kind === "identity-continuous")).toBe(
			true,
		);
	});

	it("junction unhealthy compensates", () => {
		const trail = defineTrail({
			id: "cross-cloud",
			version: "1",
			steps: [
				{
					id: "j",
					kind: "junction-rebind",
					junction: { required: true },
				},
			],
		});
		const runner = new TrailRunner({
			tenant: "t",
			target: "prod",
			junctionHealthy: false,
		});
		// can-trail blocks before run
		const plan = runner.plan(trail);
		expect(plan.canTrail.ok).toBe(false);
		expect(
			plan.canTrail.reasons.some((r) => r.code === "junction-unhealthy"),
		).toBe(true);
	});

	it("refuses an identity-continuous step without an identity trail port", () => {
		const runner = new TrailRunner({ tenant: "acme", target: "local-dev" });
		expect(() => runner.run(identityContinuousTrail())).toThrow(
			expect.objectContaining({ code: "identity-trail-port-required" }),
		);
	});
});
