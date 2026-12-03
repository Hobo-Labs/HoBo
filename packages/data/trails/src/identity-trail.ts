/**
 * Continuous identity as first-class Trail recipe / step.
 * Preserves hands-off guarantees: Matching/policy-triggered, zero Bindle config.
 *
 * Public surface is Trails-owned DTOs only — @hobo/identity control plane,
 * dual fixtures, and can-migrate types stay private (never appear in .d.ts).
 */
import type { TrailDefinition } from "./definition.js";

// public-contract: identity trail composition schema.
export const IDENTITY_TRAIL_SCHEMA = "hobo.identity-trail/v1" as const;

/** Trails-owned dual fixture view (no identity package types). */
export type TrailIdentityFixturesView = Readonly<{
	tenant: string;
	sourceAdapter: string;
	targetAdapter: string;
	principalRef: string;
	/** Honest offline fidelity — dual path is simulated without live IdPs. */
	fidelity: "simulated";
	dualOracleOk: boolean;
	label: "contract-asserted-dual-fixtures";
}>;

/** Trails-owned can-migrate evidence (Gatekeeper-compatible shape, sealed). */
export type TrailCanMigrateEvidence = Readonly<{
	ok: boolean;
	summary: string;
	dimension: "can-migrate";
	evidence: Readonly<{
		continuousDefault: true;
		dryRun: true;
		bindleConfigRequired: false;
		sourceAdapter: string;
		targetAdapter: string;
		mode: "background";
		rollbackPosture: "compensate-to-source";
	}>;
}>;

/**
 * Public handle for hands-off continuous identity Trail.
 * Internal control plane is retained via WeakMap — never on the public type.
 */
export type IdentityTrailHandle = Readonly<{
	schemaVersion: typeof IDENTITY_TRAIL_SCHEMA;
	trail: TrailDefinition;
	/** Hands-off: never requires Bindle config. */
	bindleConfigRequired: false;
	fixtures: TrailIdentityFixturesView;
	canMigrate: TrailCanMigrateEvidence;
}>;

/** Trails-owned progressive identity dual progress (no ControlPlaneProgress). */
export type TrailIdentityProgress = Readonly<{
	migrationPresent: boolean;
	migrationId: string | null;
	state: string | null;
	rampPercent: number;
	dualOk: boolean;
	handsOff: true;
	bindleConfigRequired: false;
	continuousDefault: true;
	/** Matching/policy continuous default audit (sealed booleans only). */
	matchAudit: Readonly<{
		bindleConfigRequired: false;
		continuousDefault: true;
	}>;
}>;

export type CreateHandsOffIdentityTrailInput = Readonly<{
	tenant: string;
	sourceAdapter?: string;
	targetAdapter?: string;
	now?: () => string;
}>;

export type ActivateIdentityContinuousInput = Readonly<{
	handle: IdentityTrailHandle;
	tenant?: string;
	sourceAdapter?: string;
	targetAdapter?: string;
}>;

export type IdentityTrailPort = Readonly<{
	createHandsOffIdentityTrail: (
		input: CreateHandsOffIdentityTrailInput,
	) => IdentityTrailHandle;
	activateIdentityContinuousFromMatching: (
		input: ActivateIdentityContinuousInput,
	) => TrailIdentityProgress;
	advanceIdentityTrailRamp: (
		handle: IdentityTrailHandle,
		targetPercent: number,
	) => TrailIdentityProgress;
}>;

/**
 * Assert architecture guarantee: pure identity continuous never requires Bindle.
 */
export function assertIdentityContinuousHandsOff(
	handle: IdentityTrailHandle,
): void {
	if (handle.bindleConfigRequired !== false) {
		throw Object.assign(
			new Error("identity continuous must not require Bindle config"),
			{ code: "identity-trail-bindle-required" },
		);
	}
	if (handle.trail.recipeList?.[0] !== "identity.continuous") {
		throw Object.assign(
			new Error("identity trail must use identity.continuous recipe"),
			{ code: "identity-trail-recipe" },
		);
	}
	if (!handle.canMigrate.evidence.continuousDefault) {
		throw Object.assign(
			new Error("can-migrate must report continuousDefault"),
			{ code: "identity-trail-continuous" },
		);
	}
	if (handle.canMigrate.evidence.bindleConfigRequired !== false) {
		throw Object.assign(
			new Error("can-migrate must report bindleConfigRequired:false"),
			{ code: "identity-trail-bindle" },
		);
	}
}
