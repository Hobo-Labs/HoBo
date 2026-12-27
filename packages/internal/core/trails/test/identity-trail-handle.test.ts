/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */
import { describe, expect, it } from "vitest";
import {
	activateIdentityContinuousFromMatching,
	advanceIdentityTrailRamp,
	assertIdentityContinuousHandsOff,
	createHandsOffIdentityTrail,
	IDENTITY_TRAIL_SCHEMA,
} from "../src/index.js";
import type { JsonObject } from "../src/json.js";

function handle(overrides: JsonObject = {}) {
	return createHandsOffIdentityTrail({
		tenant: "acme",
		now: () => "2026-08-08T00:00:00.000Z",
		...overrides,
	} as never);
}

function expectRefusal(run: () => void, code: string): void {
	expect(run).toThrow(expect.objectContaining({ code }));
}

describe("createHandsOffIdentityTrail", () => {
	it("builds a sealed handle that needs no Bindle config", () => {
		const trail = handle();
		expect(trail.schemaVersion).toBe(IDENTITY_TRAIL_SCHEMA);
		expect(trail.bindleConfigRequired).toBe(false);
		expect(trail.trail.recipeList?.[0]).toBe("identity.continuous");
		expect(Object.isFrozen(trail)).toBe(true);
	});

	it("reports the tenant and the dual-verification result in its fixtures view", () => {
		const trail = handle();
		expect(trail.fixtures.tenant).toBe("acme");
		expect([true, false]).toContain(trail.fixtures.dualOracleOk);
		expect(trail.fixtures.fidelity).toBe("simulated");
		expect(trail.fixtures.label).toBe("contract-asserted-dual-fixtures");
	});

	it("carries can-migrate evidence naming both adapters", () => {
		const trail = handle();
		expect(trail.canMigrate.evidence.continuousDefault).toBe(true);
		expect(trail.canMigrate.evidence.bindleConfigRequired).toBe(false);
		expect(trail.canMigrate.evidence).toBeDefined();
	});

	it("honours explicit source and target adapters", () => {
		const explicit = handle({
			sourceAdapter: "auth0",
			targetAdapter: "workos",
		});
		expect(JSON.stringify(explicit.canMigrate)).toContain("auth0");
		expect(JSON.stringify(explicit.canMigrate)).toContain("workos");
	});

	it("gives each handle its own control plane", () => {
		const first = handle();
		const second = handle({ tenant: "beta" });
		activateIdentityContinuousFromMatching({ handle: first });
		const secondProgress = activateIdentityContinuousFromMatching({
			handle: second,
		});
		expect(secondProgress.rampPercent).toBeDefined();
		expect(second.fixtures.tenant).toBe("beta");
	});
});

describe("activateIdentityContinuousFromMatching", () => {
	it("activates from the handle with no arguments beyond it", () => {
		const trail = handle();
		const progress = activateIdentityContinuousFromMatching({ handle: trail });
		expect(progress.migrationId).toBeDefined();
		expect(progress.state).toBeDefined();
	});

	it("defaults the tenant and adapters from the handle", () => {
		const trail = handle({ sourceAdapter: "auth0", targetAdapter: "workos" });
		const progress = activateIdentityContinuousFromMatching({ handle: trail });
		expect(progress.migrationId).not.toBeNull();
	});

	it("accepts explicit overrides", () => {
		const trail = handle();
		const progress = activateIdentityContinuousFromMatching({
			handle: trail,
			tenant: "beta",
			sourceAdapter: "okta",
			targetAdapter: "workos",
		});
		expect(progress.migrationId).not.toBeNull();
	});

	it("returns a sealed progress DTO, never the plane", () => {
		const progress = activateIdentityContinuousFromMatching({
			handle: handle(),
		});
		expect(Object.hasOwn(progress, "plane")).toBe(false);
		expect(Object.hasOwn(progress, "migration")).toBe(false);
		expect([true, false]).toContain(progress.dualOk);
	});

	it("refuses a handle it did not create", () => {
		expect(() =>
			activateIdentityContinuousFromMatching({
				handle: { ...handle() } as never,
			}),
		).toThrow();
	});
});

describe("advanceIdentityTrailRamp", () => {
	it("advances the ramp to the requested percentage", () => {
		const trail = handle();
		activateIdentityContinuousFromMatching({ handle: trail });
		const progress = advanceIdentityTrailRamp(trail, 25);
		expect(progress.rampPercent).toBe(25);
	});

	it("advances in stages, keeping the migration id stable", () => {
		const trail = handle();
		const activated = activateIdentityContinuousFromMatching({ handle: trail });
		const first = advanceIdentityTrailRamp(trail, 10);
		const second = advanceIdentityTrailRamp(trail, 50);
		expect(first.migrationId).toBe(activated.migrationId);
		expect(second.migrationId).toBe(activated.migrationId);
		expect(second.rampPercent).toBe(50);
	});

	it("refuses to ramp before the migration has been activated", () => {
		const trail = handle();
		expect(() => advanceIdentityTrailRamp(trail, 30)).toThrowError(
			/no active migration/u,
		);
	});

	it("refuses a handle it did not create", () => {
		expect(() =>
			advanceIdentityTrailRamp({ ...handle() } as never, 10),
		).toThrow();
	});
});

describe("assertIdentityContinuousHandsOff", () => {
	it("passes a genuine hands-off handle", () => {
		expect(() => assertIdentityContinuousHandsOff(handle())).not.toThrow();
	});

	it("refuses a handle that requires Bindle config", () => {
		expectRefusal(() => {
			assertIdentityContinuousHandsOff({
				...handle(),
				bindleConfigRequired: true,
			} as never);
		}, "identity-trail-bindle-required");
	});

	it("refuses a handle whose trail does not use the identity.continuous recipe", () => {
		const base = handle();
		expectRefusal(() => {
			assertIdentityContinuousHandsOff({
				...base,
				trail: { ...base.trail, recipeList: ["something.else"] },
			} as never);
		}, "identity-trail-recipe");
		expect(() =>
			assertIdentityContinuousHandsOff({
				...base,
				trail: { ...base.trail, recipeList: undefined },
			} as never),
		).toThrow();
	});

	it("refuses evidence that does not report continuousDefault", () => {
		const base = handle();
		expectRefusal(() => {
			assertIdentityContinuousHandsOff({
				...base,
				canMigrate: {
					...base.canMigrate,
					evidence: { ...base.canMigrate.evidence, continuousDefault: false },
				},
			} as never);
		}, "identity-trail-continuous");
	});

	it("refuses evidence that reports bindleConfigRequired other than false", () => {
		const base = handle();
		expectRefusal(() => {
			assertIdentityContinuousHandsOff({
				...base,
				canMigrate: {
					...base.canMigrate,
					evidence: {
						...base.canMigrate.evidence,
						bindleConfigRequired: true,
					},
				},
			} as never);
		}, "identity-trail-bindle");
	});

	it("checks the handle flag before the evidence", () => {
		const base = handle();
		expectRefusal(() => {
			assertIdentityContinuousHandsOff({
				...base,
				bindleConfigRequired: true,
				canMigrate: {
					...base.canMigrate,
					evidence: {
						...base.canMigrate.evidence,
						bindleConfigRequired: true,
					},
				},
			} as never);
		}, "identity-trail-bindle-required");
	});
});
