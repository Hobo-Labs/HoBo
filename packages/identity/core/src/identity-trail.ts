import {
	type ActivateIdentityContinuousInput,
	type CreateHandsOffIdentityTrailInput,
	IDENTITY_TRAIL_SCHEMA,
	type IdentityTrailHandle,
	type IdentityTrailPort,
	identityContinuousTrail,
	type ProgressiveFlagPort,
	type TrailCanMigrateEvidence,
	type TrailIdentityFixturesView,
	type TrailIdentityProgress,
} from "@hobo/trails";
import { evaluateCanMigrate } from "./can-migrate.js";
import { dualVerifyClaims } from "./dual-adapter.js";
import { FeatureFlagStore } from "./feature-flag-store.js";
import { IdentityMigrationControlPlane } from "./migration-control-plane.js";
import {
	createContractAssertedDualFixtures,
	type DualIdentityFixtures,
} from "./migration-dual-fixtures.js";

type InternalIdentityState = {
	plane: IdentityMigrationControlPlane;
	rawFixtures: DualIdentityFixtures;
};

const identityInternals = new WeakMap<object, InternalIdentityState>();

function requireInternals(handle: IdentityTrailHandle): InternalIdentityState {
	const state = identityInternals.get(handle);
	if (!state) {
		throw Object.assign(
			new Error("identity trail handle is not bound to a control plane"),
			{ code: "identity-trail-unbound" },
		);
	}
	return state;
}

function toFixturesView(
	fixtures: DualIdentityFixtures,
	dualOracleOk: boolean,
): TrailIdentityFixturesView {
	return Object.freeze({
		tenant: fixtures.tenant,
		sourceAdapter: fixtures.sourceAdapter,
		targetAdapter: fixtures.targetAdapter,
		principalRef: fixtures.principalRef,
		fidelity: "simulated" as const,
		dualOracleOk,
		label: "contract-asserted-dual-fixtures" as const,
	});
}

function toCanMigrateEvidence(
	ok: boolean,
	summary: string,
	sourceAdapter: string,
	targetAdapter: string,
): TrailCanMigrateEvidence {
	return Object.freeze({
		ok,
		summary,
		dimension: "can-migrate" as const,
		evidence: Object.freeze({
			continuousDefault: true as const,
			dryRun: true as const,
			bindleConfigRequired: false as const,
			sourceAdapter,
			targetAdapter,
			mode: "background" as const,
			rollbackPosture: "compensate-to-source" as const,
		}),
	});
}

function toIdentityProgress(input: {
	readonly migrationId: string | null;
	readonly state: string | null;
	readonly rampPercent: number;
	readonly dualOk: boolean;
}): TrailIdentityProgress {
	return Object.freeze({
		migrationPresent: input.migrationId !== null,
		migrationId: input.migrationId,
		state: input.state,
		rampPercent: input.rampPercent,
		dualOk: input.dualOk,
		handsOff: true as const,
		bindleConfigRequired: false as const,
		continuousDefault: true as const,
		matchAudit: Object.freeze({
			bindleConfigRequired: false as const,
			continuousDefault: true as const,
		}),
	});
}

export function createHandsOffIdentityTrail(
	input: CreateHandsOffIdentityTrailInput,
): IdentityTrailHandle {
	const fixtures = createContractAssertedDualFixtures({
		tenant: input.tenant,
		...(input.sourceAdapter !== undefined
			? { sourceAdapter: input.sourceAdapter }
			: undefined),
		...(input.targetAdapter !== undefined
			? { targetAdapter: input.targetAdapter }
			: undefined),
	});
	const dualOracle = dualVerifyClaims({
		mapping: fixtures.mapping,
		sourceClaims: fixtures.sourceClaims,
		targetClaims: fixtures.targetClaims,
		tenant: fixtures.tenant,
	});
	const plane = new IdentityMigrationControlPlane({
		tenant: input.tenant,
		...(input.now !== undefined ? { now: input.now } : undefined),
	});
	const canMigrate = evaluateCanMigrate({
		sourceAdapter: fixtures.sourceAdapter,
		targetAdapter: fixtures.targetAdapter,
		mapping: fixtures.mapping,
		dualOracleReady: dualOracle.ok,
		policyAllowsContinuous: true,
	});
	const handle: IdentityTrailHandle = Object.freeze({
		schemaVersion: IDENTITY_TRAIL_SCHEMA,
		trail: identityContinuousTrail(),
		bindleConfigRequired: false as const,
		fixtures: toFixturesView(fixtures, dualOracle.ok),
		canMigrate: toCanMigrateEvidence(
			canMigrate.ok,
			canMigrate.summary,
			fixtures.sourceAdapter,
			fixtures.targetAdapter,
		),
	});
	identityInternals.set(handle, { plane, rawFixtures: fixtures });
	return handle;
}

export function activateIdentityContinuousFromMatching(
	input: ActivateIdentityContinuousInput,
): TrailIdentityProgress {
	const { plane, rawFixtures } = requireInternals(input.handle);
	const progress = plane.onMatchingDecision({
		tenant: input.tenant ?? input.handle.fixtures.tenant,
		sourceAdapter: input.sourceAdapter ?? rawFixtures.sourceAdapter,
		targetAdapter: input.targetAdapter ?? rawFixtures.targetAdapter,
	});
	const migration = progress.migration;
	return toIdentityProgress({
		migrationId: migration?.id ?? null,
		state: migration?.state ?? null,
		rampPercent: migration?.rampPercent ?? 0,
		dualOk: progress.status.present ? progress.status.failedChecks === 0 : true,
	});
}

export function advanceIdentityTrailRamp(
	handle: IdentityTrailHandle,
	targetPercent: number,
): TrailIdentityProgress {
	const { plane } = requireInternals(handle);
	const progress = plane.advanceRamp(targetPercent);
	const migration = progress.migration;
	return toIdentityProgress({
		migrationId: migration?.id ?? null,
		state: migration?.state ?? null,
		rampPercent: migration?.rampPercent ?? targetPercent,
		dualOk: progress.status.present ? progress.status.failedChecks === 0 : true,
	});
}

export const identityTrailPort: IdentityTrailPort = Object.freeze({
	createHandsOffIdentityTrail,
	activateIdentityContinuousFromMatching,
	advanceIdentityTrailRamp,
});

export function createProgressiveFlagPort(
	now: () => string,
): ProgressiveFlagPort {
	const store = new FeatureFlagStore({ now });
	return {
		define(input) {
			store.define({
				key: input.key,
				percentage: input.percentage,
				enabled: input.enabled !== false,
				state: "ENABLED",
				defaultValue: input.defaultValue ?? false,
				...(input.metadata !== undefined
					? { metadata: input.metadata }
					: undefined),
			});
		},
	};
}
