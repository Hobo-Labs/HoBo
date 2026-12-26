import type { HttpTransport } from "@hobo/core";
import {
	type ArtifactRef,
	type BuildManifestRecord,
	BuildOrigin,
	type DiscoveredArtifactRecord,
	type ProvenanceRef,
	type ReasonRecord,
} from "../_generated/cd_pb.js";
import {
	checkSignedReleaseRule,
	type ParsedSignedReleasePolicy,
} from "../_generated/cue/unnamed/parse.js";
import { ARTIFACT_REASON } from "../artifacts/reasons.js";
import { isJsonObject } from "../builds/json.js";
import { BUILD_REASON, refuse } from "../builds/reasons.js";
import type {
	CdBase,
	Digest,
	ProvenanceVerifier,
	Refusal,
	TelemetrySink,
} from "../ports.js";
import { canonical, sha256Digest } from "../sources/json.js";
import { SOURCE_REASON } from "../sources/reasons.js";
import { publicGoodSeedRoot } from "./sigstore.js";
import {
	ProvenanceTrustPolicyError,
	SIGSTORE_PUBLIC_GOOD_SEED,
} from "./trust-policy.js";
import { createProvenanceVerifier } from "./verifier.js";

export { parseSignedReleasePolicy } from "../_generated/cue/unnamed/parse.js";
export type SignedReleasePolicy = ParsedSignedReleasePolicy;

export type SignedReleaseRule = Readonly<{
	artifacts: readonly string[];
	policy: SignedReleasePolicy;
}>;

export type SignedReleases = Readonly<{
	id: Digest;
	provenance: ProvenanceVerifier;
	covers(artifactName: string): boolean;
	attests(artifact: ArtifactRef, provenance: readonly ProvenanceRef[]): boolean;
	refuse(
		build: Readonly<{
			manifest?: BuildManifestRecord | undefined;
			origin: BuildOrigin;
		}>,
	): Refusal | undefined;
	reopens(
		record: DiscoveredArtifactRecord,
		outcome: Readonly<{
			outcome: string;
			reasons: readonly ReasonRecord[];
			trustPolicy: string;
		}>,
	): boolean;
}>;

const UNTRUSTED_CODES: ReadonlySet<string> = new Set([
	SOURCE_REASON.provenanceMissing,
	SOURCE_REASON.provenanceRejected,
	ARTIFACT_REASON.unverifiable,
	BUILD_REASON.releaseUntrusted,
]);

export function createSignedReleases(
	d: CdBase &
		Readonly<{
			http: HttpTransport;
			telemetry?: TelemetrySink;
		}>,
	input: SignedReleaseRule,
): SignedReleases {
	const { policy } = input;
	const rule = checkSignedReleaseRule(input);
	if (!rule.ok || !isJsonObject(policy))
		throw new ProvenanceTrustPolicyError(
			"the signed-release rule",
			"at least one artifact name and a parsed policy",
		);
	const artifacts = new Set(rule.value.artifacts);
	const { trustedRoot, issuers } = policy.sigstore;
	const provenance = createProvenanceVerifier({
		...d,
		trustPolicy: policy,
	});
	const id = sha256Digest(
		canonical({
			artifacts: [...artifacts].sort(),
			policy,
			root:
				trustedRoot === SIGSTORE_PUBLIC_GOOD_SEED ? publicGoodSeedRoot() : null,
		}),
	);
	const covers = (name: string) => artifacts.has(name);
	const attests = (
		artifact: ArtifactRef,
		refs: readonly ProvenanceRef[],
	): boolean =>
		covers(artifact.name) &&
		refs.some(
			(ref) =>
				ref.verified &&
				ref.verifier === "sigstore" &&
				policy.signerIdentities.includes(ref.signerIdentity) &&
				policy.builderIds.includes(ref.builderId) &&
				issuers.includes(ref.issuer) &&
				ref.subjectDigests.includes(artifact.digest),
		);
	return Object.freeze({
		id,
		provenance,
		covers,
		attests,
		refuse({ manifest, origin }) {
			const untrusted = manifest?.artifacts.find(
				(artifact) =>
					covers(artifact.name) &&
					!(
						origin === BuildOrigin.SOURCE_DISCOVERY &&
						attests(artifact, manifest.provenance)
					),
			);
			return untrusted
				? refuse(
						BUILD_REASON.releaseUntrusted,
						`${untrusted.name} ${untrusted.digest} has no signature from ${policy.signerIdentities.join(" or ")} that this Station checked`,
						"Publish the release through its signing workflow and let the Station discover it from the signed index. A build recorded by hand, or before signatures were required, cannot carry it.",
						untrusted.name,
					)
				: undefined;
		},
		reopens: (record, { outcome, reasons, trustPolicy }) =>
			(outcome === "skipped" || outcome === "refused") &&
			trustPolicy !== id &&
			reasons.some(
				(item) =>
					UNTRUSTED_CODES.has(item.code) &&
					(covers(item.subject) || covers(record.artifact?.name ?? "")),
			),
	} satisfies SignedReleases);
}
