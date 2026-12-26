import { type JsonValue, stableDigest } from "@hobo/core";
import { isJsonNumber, isJsonObject, parseJsonObject } from "@hobo/core/json";
import { compareCodeUnits } from "@hobo/core/order";
import type {
	EvidenceKind,
	EvidenceRecord,
	Listing,
	Publisher,
	Reviewer,
	SigningKeys,
} from "../_generated/cue/marketplace/types.js";
import type { BundleManifest } from "../ingest.js";
import {
	parseProvenanceStatement,
	type SignatureVerifier,
	type VerificationResult,
	verifyAttestedDigest,
	verifyBundleProvenance,
} from "../provenance.js";

export type EvidenceStatus =
	| Readonly<{ status: "verified"; by: string; expiresAt: number }>
	| Readonly<{ status: "expired"; by: string; expiredAt: number }>
	| Readonly<{ status: "failed"; by: string; reason: string }>
	| Readonly<{ status: "missing"; reason: string }>;

export type ListingEvidence = Readonly<{
	identity: EvidenceStatus;
	provenance: EvidenceStatus;
	conformance: EvidenceStatus;
	securityReview: EvidenceStatus;
}>;

export type SignatureCheck =
	| Readonly<{ status: "valid" | "expired"; digest: string; endsAt: number }>
	| Readonly<{ status: "refused"; reasons: readonly string[] }>;

export function evidenceDigest(record: EvidenceRecord): string {
	return stableDigest({ ...record });
}

const LAST_INSTANT = 8_640_000_000_000;

function expiryOf(attestation: string): number | undefined {
	const claims = parseJsonObject(
		Buffer.from(attestation.split(".")[1] ?? "", "base64url").toString("utf8"),
	);
	return isJsonNumber(claims.exp)
		? Math.min(claims.exp, LAST_INSTANT)
		: undefined;
}

async function checkSignature(
	attestation: string,
	{ subject, issuer, audience, jwks }: SigningKeys,
	now: number,
	verify: (verifier: SignatureVerifier) => Promise<VerificationResult>,
): Promise<SignatureCheck> {
	const endsAt = expiryOf(attestation);
	if (endsAt === undefined)
		return { status: "refused", reasons: ["the signature has no end date"] };
	const expired = endsAt <= now;
	const result = await verify({
		jwks: { keys: jwks.keys.filter(isJsonObject) },
		issuer,
		audience,
		now: expired ? endsAt - 1 : now,
	});
	if (result.status !== "verified")
		return {
			status: "refused",
			reasons: result.status === "failed" ? result.reasons : [result.reason],
		};
	if (result.signedBy !== subject)
		return {
			status: "refused",
			reasons: ["the signature belongs to someone other than this publisher"],
		};
	return {
		status: expired ? "expired" : "valid",
		digest: result.manifestDigest,
		endsAt,
	};
}

export function checkListingSignature(
	{ attestation, provenance }: Listing,
	manifest: BundleManifest,
	{ signing }: Publisher,
	now: number,
): Promise<SignatureCheck> {
	return checkSignature(attestation, signing, now, (verifier) =>
		verifyBundleProvenance({
			manifest,
			attestation,
			verifier,
			...(provenance !== undefined && {
				statement: provenance.statement as JsonValue,
			}),
		}),
	);
}

function identityEvidence(
	{ identity }: Publisher,
	now: number,
): EvidenceStatus {
	if (identity === undefined || identity.verifiedAt > now)
		return {
			status: "missing",
			reason: "HoBo has no record of checking who this publisher is.",
		};
	const by = "the operator of this console";
	return identity.expiresAt <= now
		? { status: "expired", by, expiredAt: identity.expiresAt }
		: { status: "verified", by, expiresAt: identity.expiresAt };
}

async function provenanceEvidence(
	{ provenance }: Listing,
	{ name, builders }: Publisher,
	signature: Exclude<SignatureCheck, { status: "refused" }>,
	now: number,
): Promise<EvidenceStatus> {
	if (signature.status === "expired")
		return { status: "expired", by: name, expiredAt: signature.endsAt };
	if (provenance === undefined)
		return {
			status: "missing",
			reason: "The registry holds no record of how this version was built.",
		};
	const { attestation } = provenance;
	const statement = provenance.statement as JsonValue;
	const parsed = parseProvenanceStatement(statement);
	const builder =
		parsed.ok &&
		builders.find(({ id }) => id === parsed.statement.predicate.builderId);
	if (!builder)
		return {
			status: "failed",
			by: "the operator of this console",
			reason: "It names a builder that is not accepted for this publisher.",
		};
	const built = await checkSignature(
		attestation,
		builder.signing,
		now,
		(verifier) =>
			verifyAttestedDigest(attestation, stableDigest(statement), verifier),
	);
	if (built.status === "refused")
		return {
			status: "failed",
			by: "the operator of this console",
			reason: "The builder it names did not sign this build record.",
		};
	const endsAt = Math.min(built.endsAt, signature.endsAt);
	return built.status === "expired"
		? { status: "expired", by: builder.id, expiredAt: built.endsAt }
		: { status: "verified", by: builder.id, expiresAt: endsAt };
}

async function reviewEvidence(
	kind: EvidenceKind,
	{ evidence }: Listing,
	reviewers: readonly Reviewer[],
	digest: string,
	now: number,
): Promise<EvidenceStatus> {
	const offered = evidence.filter(({ record }) => record.kind === kind);
	const accepted: Readonly<{
		record: EvidenceRecord;
		by: string;
		endsAt: number;
	}>[] = [];
	for (const { record, attestation } of offered) {
		if (record.subject !== digest || record.issuedAt > now) continue;
		for (const { name, kinds, signing } of reviewers) {
			if (!kinds.includes(kind)) continue;
			const signature = await checkSignature(
				attestation,
				signing,
				now,
				(verifier) =>
					verifyAttestedDigest(attestation, evidenceDigest(record), verifier),
			);
			if (signature.status === "refused") continue;
			accepted.push({
				record,
				by: name,
				endsAt: Math.min(record.expiresAt, signature.endsAt),
			});
			break;
		}
	}
	const [latest] = accepted.sort(
		(left, right) =>
			right.record.issuedAt - left.record.issuedAt ||
			compareCodeUnits(left.record.outcome, right.record.outcome) ||
			left.endsAt - right.endsAt ||
			compareCodeUnits(left.by, right.by) ||
			compareCodeUnits(left.record.summary, right.record.summary),
	);
	if (latest === undefined)
		return {
			status: "missing",
			reason:
				offered.length === 0
					? "The registry holds no result for this version."
					: "No trusted reviewer independent of the publisher signed a result for this version.",
		};
	const { record, by, endsAt } = latest;
	if (record.outcome === "failed")
		return { status: "failed", by, reason: record.summary };
	return endsAt <= now
		? { status: "expired", by, expiredAt: endsAt }
		: { status: "verified", by, expiresAt: endsAt };
}

export async function listingEvidence(
	listing: Listing,
	publisher: Publisher,
	reviewers: readonly Reviewer[],
	signature: Exclude<SignatureCheck, { status: "refused" }>,
	now: number,
): Promise<ListingEvidence> {
	const independent = reviewers.filter(
		({ signing }) =>
			signing.issuer !== publisher.signing.issuer ||
			signing.subject !== publisher.signing.subject,
	);
	const reviewed = (kind: EvidenceKind) =>
		reviewEvidence(kind, listing, independent, signature.digest, now);
	const [provenance, conformance, securityReview] = await Promise.all([
		provenanceEvidence(listing, publisher, signature, now),
		reviewed("conformance"),
		reviewed("security-review"),
	]);
	return {
		identity: identityEvidence(publisher, now),
		provenance,
		conformance,
		securityReview,
	};
}
