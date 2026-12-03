import {
	assertIdentityContinuousHandsOff,
	composeTrailWithRecipes,
	defineTrail,
	orderTrailSteps,
	PLATFORM_RECIPES,
	runTrailGoldenSuite,
	TrailRunner,
} from "@hobo/trails";
import { describe, expect, it } from "vitest";
import {
	activateIdentityContinuousFromMatching,
	createContractAssertedTrailFixtures,
	createHandsOffIdentityTrail,
	identityTrailPort,
} from "../src/index.js";

describe("Trails identity continuity", () => {
	it("identity continuous is hands-off and Matching-activated via sealed DTOs", () => {
		const handle = createHandsOffIdentityTrail({ tenant: "acme" });
		assertIdentityContinuousHandsOff(handle);
		expect(handle.bindleConfigRequired).toBe(false);
		expect(handle.canMigrate.evidence.continuousDefault).toBe(true);
		expect(handle.canMigrate.evidence.bindleConfigRequired).toBe(false);
		expect("plane" in handle).toBe(false);
		const progress = activateIdentityContinuousFromMatching({ handle });
		expect(progress.bindleConfigRequired).toBe(false);
		expect(progress.handsOff).toBe(true);
		expect(progress.matchAudit.bindleConfigRequired).toBe(false);
		expect(progress.matchAudit.continuousDefault).toBe(true);
		expect(progress.migrationPresent).toBe(true);
		expect(progress.migrationId).toBeTruthy();
	});

	it("runs progressive dual Trail (identity + data) to cutover", () => {
		const fx = createContractAssertedTrailFixtures({ tenant: "acme" });
		const plan = fx.runner.plan(fx.appTrail);
		expect(plan.canTrail.ok).toBe(true);
		expect(plan.identityContinuous).toBe(true);
		const result = fx.runner.run(fx.appTrail);
		expect(result.cutover).toBe(true);
		expect(result.aborted).toBe(false);
		expect(result.rampPercent).toBe(100);
		expect(result.run.state).toBe("cutover");
		expect(result.history.length).toBeGreaterThan(0);
		expect(result.identityProgress?.migrationPresent).toBe(true);
		expect(result.identityProgress?.handsOff).toBe(true);
		const again = fx.runner.run(fx.appTrail);
		expect(again.history.length).toBe(result.history.length);
	});

	it("fail-closed compensates on data dual divergence", () => {
		const fx = createContractAssertedTrailFixtures({ tenant: "t" });
		const result = fx.runner.run(fx.appTrail, { forceDataDiverge: true });
		expect(result.compensated).toBe(true);
		expect(result.cutover).toBe(false);
		expect(result.run.state).toBe("compensated");
		expect(result.run.dualOk).toBe(false);
		const golden = runTrailGoldenSuite(result, {
			bindleConfigRequired: false,
			continuousDefault: true,
		});
		expect(golden.find((g) => g.oracle === "fail-closed")?.ok).toBe(true);
		expect(golden.find((g) => g.oracle === "compensation")?.ok).toBe(true);
	});

	it("fail-closed when dual id sorts after validation/cutover alphabetically", () => {
		const trail = defineTrail({
			id: "app.late-dual",
			version: "1.0.0",
			recipeList: [
				PLATFORM_RECIPES.IdentityContinuous,
				PLATFORM_RECIPES.ValidationOracle,
				PLATFORM_RECIPES.CutoverGate,
			],
			steps: [
				{
					id: "schema-v1",
					kind: "schema",
					schema: { mode: "expand-contract", version: "1" },
					progressive: true,
				},
				{
					id: "z-data-dual",
					kind: "continuous-dual-data",
					dependsOn: ["schema-v1"],
					data: {
						mode: "cdc-dual",
						transformId: "late.backfill",
						checksum:
							"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					},
					progressive: true,
				},
			],
		});
		const ordered = orderTrailSteps(composeTrailWithRecipes(trail).steps).map(
			(s) => s.id,
		);
		const dualIdx = ordered.indexOf("z-data-dual");
		const valIdx = ordered.indexOf("validation-oracle");
		const cutIdx = ordered.indexOf("cutover-gate");
		expect(dualIdx).toBeGreaterThanOrEqual(0);
		expect(valIdx).toBeGreaterThan(dualIdx);
		expect(cutIdx).toBeGreaterThan(valIdx);

		const runner = new TrailRunner({
			tenant: "late",
			target: "local-dev",
			identity: identityTrailPort,
			dualOracleReady: true,
		});
		const result = runner.run(trail, { forceDataDiverge: true });
		expect(result.run.state).not.toBe("cutover");
		expect(result.run.state).toBe("compensated");
		expect(result.cutover).toBe(false);
		expect(result.compensated).toBe(true);
		expect(result.run.dualOk).toBe(false);
		const golden = runTrailGoldenSuite(result, {
			bindleConfigRequired: false,
			continuousDefault: true,
		});
		expect(golden.find((g) => g.oracle === "fail-closed")?.ok).toBe(true);
	});

	it("Golden suite passes for successful progressive dual", () => {
		const fx = createContractAssertedTrailFixtures();
		const result = fx.runner.run(fx.appTrail);
		const golden = runTrailGoldenSuite(result, {
			bindleConfigRequired: false,
			continuousDefault: true,
		});
		for (const v of golden) {
			expect(v.ok, `${v.oracle}: ${v.summary}`).toBe(true);
		}
	});

	it("local fixtures fidelity is simulated", () => {
		const fx = createContractAssertedTrailFixtures();
		expect(fx.fidelity).toBe("simulated");
		expect(fx.label).toBe("contract-asserted-trail-fixtures");
		expect(fx.identity.fixtures.fidelity).toBe("simulated");
		expect(fx.identity.fixtures.principalRef.length).toBeGreaterThan(0);
	});
});
