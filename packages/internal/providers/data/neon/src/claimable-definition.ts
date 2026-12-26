import {
	type ProfileImplementation,
	providerEvidenceExpiresAtMs,
	type SelectionCandidate,
} from "@hobo/manifest-profiles";

export const CLAIMABLE_NEON_DEFINITION_ID = "neon.claimable-postgres/v1";

export const CLAIMABLE_NEON_EVIDENCE_CHECKED_AT: string | undefined = undefined;

export const CLAIMABLE_NEON_SOURCES = [
	"https://neon.com/docs/reference/claimable-neon",
	"https://neon.com/auth.md",
	"https://neon.com/docs/connect/connection-pooling",
] as const;

export const CLAIMABLE_NEON_LIMITS = {
	maxStorageBytes: 100 * 1024 * 1024,
	maxTransferBytes: 1024 * 1024 * 1024,
	region: "aws-us-east-2",
	postgresMajorVersion: 18,
} as const;

export const CLAIMABLE_NEON_TRUST_EVIDENCE_REF =
	"hobo.evidence/provider-neon/claimable-neon";

const CONFORMANCE_REF =
	"hobo.conformance/data.postgres/v1#neon.claimable-postgres";

export type ClaimableNeonCandidateOverrides = {
	readonly evidenceCheckedAt?: string;
	readonly secretCustodyAvailable?: boolean;
	readonly hasRegisteredDriver?: boolean;
	readonly conformance?: ProfileImplementation["conformance"];
};

export function createClaimableNeonCandidate(
	overrides: ClaimableNeonCandidateOverrides = {},
): SelectionCandidate {
	const checkedAt =
		overrides.evidenceCheckedAt ?? CLAIMABLE_NEON_EVIDENCE_CHECKED_AT;
	return {
		definitionId: CLAIMABLE_NEON_DEFINITION_ID,
		providerId: "neon",
		implementsProfiles: [
			{
				profileId: "data.postgres/v1",
				versionRange: ">=1",
				realization: "native",
				conformanceRef: CONFORMANCE_REF,
				conformance: overrides.conformance ?? "pass",
			},
		],
		runtimeModels: ["wasm", "oci", "vm_iaas", "paas", "serverless_faas"],
		structuredCapabilities: {
			postgresWireProtocol: true,
			tls: true,
			transactions: true,
			constraints: true,
			jsonDocuments: true,
			preparedStatements: true,
			pooling: true,
			serverVersion: `>=${CLAIMABLE_NEON_LIMITS.postgresMajorVersion}`,
			maxStorageBytes: CLAIMABLE_NEON_LIMITS.maxStorageBytes,
			maxTransferBytes: CLAIMABLE_NEON_LIMITS.maxTransferBytes,
			region: CLAIMABLE_NEON_LIMITS.region,
			bootstrap: "public-anonymous-claimable",
			claimBoundary: "resource",
			expirySource: "provider-reported",
		},
		producesBindingProfiles: [
			"binding.postgresql/v1",
			"binding.neon-serverless/v1",
		],
		migrationProfiles: ["migration.postgres.pg-dump/v1"],
		providerClass: "verified-emerging",
		...(checkedAt === undefined
			? undefined
			: { evidenceExpiresAtMs: providerEvidenceExpiresAtMs(checkedAt) }),
		evidenceSignatureValid: true,
		creatorAuthorityAfterClaim: "absent",
		claimAtomicity: "single-resource",
		claimActionCount: 2,
		continuity: {
			endpoint: "rebound",
			data: "preserved",
			credentials: "revoked",
		},
		supportsExport: true,
		supportsRotation: false,
		supportsRevocation: false,
		inapplicableChecks: {
			"binding.rotation-preserves-identity": "no-credential-survives-claim",
		},
		sponsorExposureMinorUnits: 0,
		hasRegisteredDriver: overrides.hasRegisteredDriver ?? false,
		secretCustodyAvailable: overrides.secretCustodyAvailable ?? true,
	};
}

export type ClaimableNeonProduct = {
	readonly id: string;
	readonly providerId: string;
	readonly port: string;
	readonly semantics: Omit<
		SelectionCandidate,
		"definitionId" | "providerId" | "hasRegisteredDriver"
	> & {
		readonly schemaVersion: "hobo.resource-definition";
		readonly productId: string;
		readonly displayName: string;
		readonly placementConstraints: readonly {
			readonly key: string;
			readonly operator: "in" | "equals";
			readonly values: readonly string[];
		}[];
		readonly bootstrapStrategyRef: string;
		readonly guestLeaseTemplateRef: string;
		readonly claimStrategyRef: string;
		readonly compilerRef: string;
		readonly executorRef: string;
		readonly permissionProfileRef: string;
		readonly trustEvidenceRef: string;
		readonly sourceEvidenceRefs: readonly string[];
		readonly remediation: readonly {
			readonly code: string;
			readonly message: string;
		}[];
	};
};

const candidate = createClaimableNeonCandidate();

export const CLAIMABLE_NEON_PRODUCT: ClaimableNeonProduct = {
	id: CLAIMABLE_NEON_DEFINITION_ID,
	providerId: candidate.providerId,
	port: "data",
	semantics: {
		schemaVersion: "hobo.resource-definition",
		productId: "neon.claimable-postgres",
		displayName: "Claimable Neon Postgres",
		implementsProfiles: candidate.implementsProfiles,
		runtimeModels: candidate.runtimeModels,
		structuredCapabilities: candidate.structuredCapabilities,
		placementConstraints: [
			{
				key: "region",
				operator: "in",
				values: [CLAIMABLE_NEON_LIMITS.region],
			},
			{ key: "cloud", operator: "equals", values: ["aws"] },
		],
		producesBindingProfiles: candidate.producesBindingProfiles,
		migrationProfiles: candidate.migrationProfiles,
		bootstrapStrategyRef: "bootstrap.neon.claimable-registration/v1",
		guestLeaseTemplateRef: "lease.neon.claimable-project/v1",
		claimStrategyRef: "claim.neon.project/v1",
		compilerRef: "compile.neon.claimable-postgres/v1",
		executorRef: "execute.neon.claimable-postgres/v1",
		permissionProfileRef: "permissions.neon.anonymous-registration/v1",
		trustEvidenceRef: CLAIMABLE_NEON_TRUST_EVIDENCE_REF,
		sourceEvidenceRefs: CLAIMABLE_NEON_SOURCES,
		remediation: [
			{
				code: "EVIDENCE_STALE",
				message:
					"A person must read the pages in sourceEvidenceRefs, correct this definition where they differ, and record the date in CLAIMABLE_NEON_EVIDENCE_CHECKED_AT. Until then, choose another data.postgres/v1 product.",
			},
			{
				code: "LEASE_EXPIRED",
				message:
					"Neon deletes an unclaimed project at the expiry it reports. Claim the project before then, or provision a replacement.",
			},
			{
				code: "PROVIDER_OPERATION_AMBIGUOUS",
				message:
					"Neon documents no way to look up a registration that never answered. The project, if it exists, expires unclaimed. Use a new idempotency key to register another one.",
			},
		],
		providerClass: candidate.providerClass,
		...(candidate.evidenceExpiresAtMs === undefined
			? undefined
			: { evidenceExpiresAtMs: candidate.evidenceExpiresAtMs }),
		evidenceSignatureValid: candidate.evidenceSignatureValid,
		creatorAuthorityAfterClaim: candidate.creatorAuthorityAfterClaim,
		claimAtomicity: candidate.claimAtomicity,
		claimActionCount: candidate.claimActionCount,
		continuity: candidate.continuity,
		supportsExport: candidate.supportsExport,
		supportsRotation: candidate.supportsRotation,
		supportsRevocation: candidate.supportsRevocation,
		...(candidate.inapplicableChecks === undefined
			? undefined
			: { inapplicableChecks: candidate.inapplicableChecks }),
		sponsorExposureMinorUnits: candidate.sponsorExposureMinorUnits,
		secretCustodyAvailable: candidate.secretCustodyAvailable,
	},
};
