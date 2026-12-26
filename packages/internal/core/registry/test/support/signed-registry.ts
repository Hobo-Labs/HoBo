import { stableDigest } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { createInMemoryKms, JwtSvidIssuer } from "@hobo/identity-core";
import {
	BUNDLE_MANIFEST_SCHEMA,
	bundleManifestDigest,
	ingestBundleManifest,
} from "../../src/index.js";
import {
	type EvidenceRecord,
	evidenceDigest,
	type SignedEvidence,
} from "../../src/marketplace/index.js";

export const NOW = 1_754_000_000;
export const HOUR = 3600;
export const BUILDER = "https://builder.example/hobo";

export type Signer = Readonly<{
	signing: {
		issuer: string;
		audience: string;
		subject: string;
		jwks: { keys: JsonObject[] };
	};
	sign(digest: string, exp?: number): Promise<string>;
}>;

export function signer(id: string): Signer {
	const kms = createInMemoryKms();
	kms.generateRsaKey(id);
	const issuer = new JwtSvidIssuer({
		issuerUrl: `https://${id}.example`,
		kms,
		activeKeyId: id,
		jwksKeyIds: [id],
	});
	const audience = "hobo-registry";
	const subject = `spiffe://hobo/${id}`;
	return {
		signing: {
			issuer: issuer.issuerUrl,
			audience,
			subject,
			jwks: issuer.jwks(),
		},
		sign: (digest, exp = NOW + HOUR) =>
			issuer.signJwtSvid({
				sub: subject,
				aud: audience,
				tenant: "t1",
				parentPrincipal: { kind: "service", id },
				codeVersion: { digest, version: "1" },
				scope: [],
				exp,
				nbf: NOW - 10 * HOUR,
				iat: NOW - 10 * HOUR,
			}),
	};
}

export function manifestOf(name: string, port = "hobo:kv") {
	return {
		schema: BUNDLE_MANIFEST_SCHEMA,
		name,
		version: "1.0.0",
		provider: "cloudflare",
		capabilities: [{ port, features: ["ttl"] }],
		description: `${name} bundle`,
	};
}

export function digestOf(manifest: ReturnType<typeof manifestOf>): string {
	const ingested = ingestBundleManifest(manifest);
	if (!ingested.ok) throw new Error("the fixture manifest must be readable");
	return bundleManifestDigest(ingested.manifest);
}

function statementOf(digest: string, builder = BUILDER) {
	return {
		_type: "https://in-toto.io/Statement/v1",
		subject: [{ name: "bundle", digest: { sha256: digest.slice(7) } }],
		predicateType: "https://slsa.dev/provenance/v1",
		predicate: {
			runDetails: { builder: { id: builder } },
			buildDefinition: { buildType: `${BUILDER}/bundle@v1` },
		},
	};
}

export async function builtBy(
	by: Signer,
	digest: string,
	{ builder = BUILDER, ends }: { builder?: string; ends?: number } = {},
) {
	const statement = statementOf(digest, builder);
	return {
		statement,
		attestation: await by.sign(stableDigest(statement), ends),
	};
}

export async function review(
	by: Signer,
	record: Pick<EvidenceRecord, "kind" | "subject"> & Partial<EvidenceRecord>,
	signatureEnds?: number,
): Promise<SignedEvidence> {
	const full: EvidenceRecord = {
		schema: "hobo.registry.evidence/v1",
		outcome: "passed",
		summary: "All checks passed.",
		issuedAt: NOW - HOUR,
		expiresAt: NOW + HOUR,
		...record,
	};
	return {
		record: full,
		attestation: await by.sign(evidenceDigest(full), signatureEnds),
	};
}

export async function listingOf(
	publisher: string,
	by: Signer,
	builder: Signer,
	reviewer: Signer,
	manifest = manifestOf("kv-cache"),
) {
	const digest = digestOf(manifest);
	const [attestation, ...evidence] = await Promise.all([
		by.sign(digest),
		review(reviewer, { kind: "conformance", subject: digest }),
		review(reviewer, { kind: "security-review", subject: digest }),
	]);
	return {
		publisher,
		name: manifest.name,
		version: manifest.version,
		manifest,
		attestation,
		provenance: await builtBy(builder, digest),
		evidence,
		lifecycle: { state: "available" },
	};
}
