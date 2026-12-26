import {
	type ProfileImplementation,
	providerEvidenceExpiresAtMs,
	type SelectionCandidate,
} from "@hobo/manifest-profiles";

import {
	NEON_DEFINITION_ID,
	NEON_PROVIDER_ID,
	NEON_UNCLAIMED_LIMITS,
} from "./driver.js";
import { NEON_EVIDENCE_CHECKED_AT } from "./evidence.js";

export { NEON_EVIDENCE_CHECKED_AT } from "./evidence.js";

export const NEON_CONFORMANCE_REF = `hobo.conformance/data.postgres/v1#neon.claimable-postgres@${NEON_EVIDENCE_CHECKED_AT}`;

export const NEON_PROFILE_IMPLEMENTATIONS: readonly ProfileImplementation[] = [
	{
		profileId: "data.postgres/v1",
		versionRange: ">=1",
		realization: "native",
		conformanceRef: NEON_CONFORMANCE_REF,
		conformance: "pass",
	},
];

export type NeonCandidateOverrides = {
	/** Epoch ms after which the trust evidence must be re-gathered. */
	readonly evidenceExpiresAtMs?: number;
	/** Set false until the catalog owner has signed this evidence. */
	readonly evidenceSignatureValid?: boolean;
	readonly secretCustodyAvailable?: boolean;
	readonly hasRegisteredDriver?: boolean;
	readonly conformance?: ProfileImplementation["conformance"];
};

export function createNeonClaimablePostgresCandidate(
	overrides: NeonCandidateOverrides = {},
): SelectionCandidate {
	const conformance = overrides.conformance ?? "pass";
	return {
		definitionId: NEON_DEFINITION_ID,
		providerId: NEON_PROVIDER_ID,
		implementsProfiles: NEON_PROFILE_IMPLEMENTATIONS.map((implementation) => ({
			...implementation,
			conformance,
		})),
		// A managed Postgres endpoint is reachable from every runtime model:
		// wasm and serverless callers use the Neon serverless driver over
		// HTTP/WebSocket, everything else opens a TCP session.
		runtimeModels: ["wasm", "oci", "vm_iaas", "paas", "serverless_faas"],
		structuredCapabilities: {
			postgresWireProtocol: true,
			tls: true,
			transactions: true,
			constraints: true,
			jsonDocuments: true,
			preparedStatements: true,
			pooling: true,
			serverVersion: `>=${NEON_UNCLAIMED_LIMITS.postgresMajorVersion}`,
			maxStorageBytes: NEON_UNCLAIMED_LIMITS.maxStorageBytes,
			// Neon-specific, non-profile facts the catalog can rank on.
			maxTransferBytes: NEON_UNCLAIMED_LIMITS.maxTransferBytes,
			region: NEON_UNCLAIMED_LIMITS.region,
			bootstrap: "public-anonymous-claimable",
			claimBoundary: "resource",
			expirySource: "provider-reported",
			// `extensions` and `maxConnections` are deliberately unset: neither
			// is documented for the unclaimed tier, and an unset capability
			// fails a required-feature gate instead of over-promising.
		},
		producesBindingProfiles: [
			"binding.postgresql/v1",
			"binding.neon-serverless/v1",
		],
		migrationProfiles: ["migration.postgres.pg-dump/v1"],
		providerClass: "verified-emerging",
		evidenceExpiresAtMs:
			overrides.evidenceExpiresAtMs ??
			providerEvidenceExpiresAtMs(NEON_EVIDENCE_CHECKED_AT),
		evidenceSignatureValid: overrides.evidenceSignatureValid ?? true,
		creatorAuthorityAfterClaim: "absent",
		claimAtomicity: "single-resource",
		claimActionCount: 2,
		continuity: {
			endpoint: "changed",
			data: "preserved",
			credentials: "rotated",
		},
		supportsExport: true,
		supportsRotation: false,
		supportsRevocation: false,
		// Anonymous, on the provider's free allowance. HoBo sponsors nothing.
		sponsorExposureMinorUnits: 0,
		hasRegisteredDriver: overrides.hasRegisteredDriver ?? true,
		secretCustodyAvailable: overrides.secretCustodyAvailable ?? true,
	};
}

export const NEON_CLAIMABLE_POSTGRES_CANDIDATE: SelectionCandidate =
	createNeonClaimablePostgresCandidate();

export type ProviderSourceRef = {
	readonly url: string;
	readonly checkedAt: string;
	readonly note: string;
};

export const NEON_SOURCE_REFS: readonly ProviderSourceRef[] = [
	{
		url: "https://neon.com/docs/reference/claimable-neon",
		checkedAt: NEON_EVIDENCE_CHECKED_AT,
		note: "HTTP reference: registration, token exchange, credentials, claim codes, claim states, error codes, Postgres 18, 72-hour expiry, 100 MB storage and 1 GB transfer",
	},
	{
		url: "https://neon.com/auth.md",
		checkedAt: NEON_EVIDENCE_CHECKED_AT,
		note: "Agent protocol: the same calls without an account, and the connection string that stops working when a claim starts",
	},
];
