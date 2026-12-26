import type {
	BindleRuntime,
	ClaimAtomicity,
	ContinuityGrade,
	CreatorAuthorityAfterClaim,
	ProfileImplementation,
	ProviderClass,
} from "@hobo/manifest-profiles";

import {
	createNeonClaimablePostgresCandidate,
	NEON_EVIDENCE_CHECKED_AT,
	NEON_SOURCE_REFS,
	type NeonCandidateOverrides,
} from "./definition.js";
import {
	NEON_DEFINITION_ID,
	NEON_PROVIDER_ID,
	NEON_UNCLAIMED_LIMITS,
} from "./driver.js";

const RESOURCE_DEFINITION_SCHEMA = "hobo.resource-definition" as const;

export type PlacementConstraint = {
	readonly key: string;
	readonly operator: "in" | "not-in" | "equals" | "exists";
	readonly values: readonly string[];
};

export type RemediationHint = {
	readonly code: string;
	readonly message: string;
};

export type ProductSemantics = {
	readonly schemaVersion: typeof RESOURCE_DEFINITION_SCHEMA;
	readonly productId: string;
	readonly displayName: string;
	readonly implementsProfiles: readonly ProfileImplementation[];
	readonly runtimeModels: readonly BindleRuntime[];
	readonly structuredCapabilities: Readonly<
		Record<string, boolean | number | string | readonly string[]>
	>;
	readonly placementConstraints: readonly PlacementConstraint[];
	readonly producesBindingProfiles: readonly string[];
	readonly requiresConnectivityProfiles?: readonly string[];
	readonly migrationProfiles: readonly string[];
	readonly bootstrapStrategyRef: string;
	readonly guestLeaseTemplateRef?: string;
	readonly claimStrategyRef: string;
	readonly compilerRef: string;
	readonly executorRef: string;
	readonly permissionProfileRef: string;
	readonly trustEvidenceRef: string;
	readonly sourceEvidenceRefs: readonly string[];
	readonly remediation: readonly RemediationHint[];
	readonly providerClass: ProviderClass;
	readonly evidenceExpiresAtMs?: number;
	readonly evidenceSignatureValid: boolean;
	readonly creatorAuthorityAfterClaim: CreatorAuthorityAfterClaim;
	readonly claimAtomicity: ClaimAtomicity;
	readonly claimActionCount: number;
	readonly continuity: {
		readonly endpoint: ContinuityGrade;
		readonly data: ContinuityGrade;
		readonly credentials:
			| "revoked"
			| "rotated"
			| "reauthorized"
			| "retained"
			| "unknown"
			| "not-applicable";
	};
	readonly supportsExport: boolean;
	readonly supportsRotation: boolean;
	readonly supportsRevocation: boolean;
	readonly sponsorExposureMinorUnits: number;
	readonly secretCustodyAvailable: boolean;
};

const NEON_BOOTSTRAP_STRATEGY_REF = "bootstrap.neon.anonymous-identity/v1";
const NEON_CLAIM_STRATEGY_REF = "claim.neon.project/v1";
const NEON_COMPILER_REF = "compile.neon.claimable-postgres/v1";
const NEON_EXECUTOR_REF = "execute.neon.claimable-postgres/v1";
const NEON_PERMISSION_PROFILE_REF = "permissions.neon.anonymous-create/v1";
const NEON_TRUST_EVIDENCE_REF = `hobo.evidence/provider-neon/claimable-neon@${NEON_EVIDENCE_CHECKED_AT}`;
const NEON_GUEST_LEASE_TEMPLATE_REF = "lease.neon.unclaimed-project/v1";

const NEON_PLACEMENT_CONSTRAINTS: readonly PlacementConstraint[] = [
	{
		key: "region",
		operator: "in",
		values: [NEON_UNCLAIMED_LIMITS.region.replace(/^aws-/u, "")],
	},
	{ key: "cloud", operator: "equals", values: ["aws"] },
];

const NEON_REMEDIATION: readonly RemediationHint[] = [
	{
		code: "CLAIM_NOT_VERIFIED",
		message:
			"Neon no longer accepts the saved identity. If someone claimed the project, get its new connection string from the Neon organization that owns it and save that in place of the old one.",
	},
	{
		code: "LEASE_EXPIRED",
		message:
			"Neon deletes an unclaimed project at the expiry it reported, 72 hours after creation today, and the data cannot be recovered. Provision a replacement, and claim it before it expires to keep it.",
	},
	{
		code: "PROVIDER_OPERATION_AMBIGUOUS",
		message:
			"The create did not return, so no saved identity can find the project. It expires by itself. Resolve the saved intent before you create another project.",
	},
	{
		code: "MIGRATION_FAILED",
		message:
			"Only migration.postgres.pg-dump/v1 is offered, because Neon does not document logical replication for an unclaimed project. Stop writes, then dump and restore.",
	},
];

export function createNeonClaimablePostgresSemantics(
	overrides: NeonCandidateOverrides = {},
): ProductSemantics {
	const candidate = createNeonClaimablePostgresCandidate(overrides);
	return {
		schemaVersion: RESOURCE_DEFINITION_SCHEMA,
		productId: "neon.claimable-postgres",
		displayName: "Claimable Neon (temporary Postgres, claimable)",
		implementsProfiles: candidate.implementsProfiles,
		runtimeModels: candidate.runtimeModels,
		structuredCapabilities: candidate.structuredCapabilities,
		placementConstraints: NEON_PLACEMENT_CONSTRAINTS,
		producesBindingProfiles: candidate.producesBindingProfiles,
		migrationProfiles: candidate.migrationProfiles,
		bootstrapStrategyRef: NEON_BOOTSTRAP_STRATEGY_REF,
		guestLeaseTemplateRef: NEON_GUEST_LEASE_TEMPLATE_REF,
		claimStrategyRef: NEON_CLAIM_STRATEGY_REF,
		compilerRef: NEON_COMPILER_REF,
		executorRef: NEON_EXECUTOR_REF,
		permissionProfileRef: NEON_PERMISSION_PROFILE_REF,
		trustEvidenceRef: NEON_TRUST_EVIDENCE_REF,
		sourceEvidenceRefs: NEON_SOURCE_REFS.map((source) => source.url),
		remediation: NEON_REMEDIATION,
		providerClass: candidate.providerClass,
		...(candidate.evidenceExpiresAtMs !== undefined
			? { evidenceExpiresAtMs: candidate.evidenceExpiresAtMs }
			: undefined),
		evidenceSignatureValid: candidate.evidenceSignatureValid,
		creatorAuthorityAfterClaim: candidate.creatorAuthorityAfterClaim,
		claimAtomicity: candidate.claimAtomicity,
		claimActionCount: candidate.claimActionCount,
		continuity: candidate.continuity,
		supportsExport: candidate.supportsExport,
		supportsRotation: candidate.supportsRotation,
		supportsRevocation: candidate.supportsRevocation,
		sponsorExposureMinorUnits: candidate.sponsorExposureMinorUnits,
		secretCustodyAvailable: candidate.secretCustodyAvailable,
	};
}

export type NeonResourceDefinition = {
	readonly id: string;
	readonly providerId: string;
	readonly port: string;
	readonly features: readonly string[];
	readonly regions: readonly string[];
	readonly specificity: number;
	readonly priority: number;
	readonly cost: {
		readonly sku: string;
		readonly unit: string;
		readonly marginalPrice: string;
	};
	readonly semantics: ProductSemantics;
	satisfies(request: { port: string; features?: string[] }): {
		readonly kind: "full" | "partial" | "none";
		readonly missing?: readonly string[];
	};
};

const POSTGRES_PORT = "data";
const POSTGRES_FEATURES: readonly string[] = [
	"postgres",
	"sql",
	"transactions",
	"anonymous-bootstrap",
	"claimable",
	"temporary",
];

export function createNeonResourceDefinition(
	overrides: NeonCandidateOverrides = {},
): NeonResourceDefinition {
	const semantics = createNeonClaimablePostgresSemantics(overrides);
	return {
		id: NEON_DEFINITION_ID,
		providerId: NEON_PROVIDER_ID,
		port: POSTGRES_PORT,
		features: POSTGRES_FEATURES,
		regions: NEON_PLACEMENT_CONSTRAINTS[0]?.values ?? [],
		specificity: 10,
		priority: 10,
		cost: {
			sku: NEON_DEFINITION_ID,
			unit: "database-hour",
			marginalPrice: "0",
		},
		semantics,
		satisfies(request) {
			if (request.port !== POSTGRES_PORT) return { kind: "none" };
			const missing = (request.features ?? []).filter(
				(feature) => !POSTGRES_FEATURES.includes(feature),
			);
			if (missing.length === 0) return { kind: "full" };
			return { kind: "partial", missing };
		},
	};
}

export const NEON_RESOURCE_DEFINITION: NeonResourceDefinition =
	createNeonResourceDefinition();
