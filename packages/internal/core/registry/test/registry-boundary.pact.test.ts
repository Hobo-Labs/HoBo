import type { JsonValue } from "@hobo/core/json";
import { createInMemoryKms, JwtSvidIssuer } from "@hobo/identity-core";
import { expect, it } from "vitest";
import pact from "../contracts/pacts/registry-boundary.pact.json" with {
	type: "json",
};
import {
	bundleManifestDigest,
	ingestBundleManifest,
	parseProvenanceStatement,
	verifyBundleProvenance,
} from "../src/index.js";

const MANIFEST_PATH = "/.well-known/hobo-bundle/manifest.json";
const PROVENANCE_PATH = "/.well-known/hobo-bundle/provenance.json";
const NOW = 1_754_000_000;
const PUBLISHER = "spiffe://hobo/bundle-publisher";

function recordedBody(path: string): JsonValue {
	const served = pact.interactions.find(
		({ request, response }) =>
			request.method === "GET" &&
			request.path === path &&
			response.status === 200,
	);
	if (served === undefined) throw new Error(`the contract serves no ${path}`);
	return served.response.body;
}

function ingestRecorded() {
	const result = ingestBundleManifest(recordedBody(MANIFEST_PATH));
	if (!result.ok) throw new Error("the recorded manifest must be importable");
	return result;
}

async function publisherAttestation(digest: string) {
	const kms = createInMemoryKms();
	kms.generateRsaKey("registry-signing-k1");
	const issuer = new JwtSvidIssuer({
		issuerUrl: "https://issuer.registry.test",
		kms,
		activeKeyId: "registry-signing-k1",
		jwksKeyIds: ["registry-signing-k1"],
	});
	const audience = "hobo-registry";
	return {
		attestation: await issuer.signJwtSvid({
			sub: PUBLISHER,
			aud: audience,
			tenant: "t1",
			parentPrincipal: { kind: "service", id: "registry" },
			codeVersion: { digest, version: "1.0.0" },
			scope: [],
			exp: NOW + 3600,
			nbf: NOW - 10,
			iat: NOW,
		}),
		verifier: {
			jwks: issuer.jwks(),
			issuer: issuer.issuerUrl,
			audience,
			now: NOW,
		},
	};
}

it("imports every field of the recorded manifest", () => {
	const { manifest, fact } = ingestRecorded();
	expect(manifest).toEqual(recordedBody(MANIFEST_PATH));
	expect(fact).toEqual({
		type: "registry.BundleImported",
		data: {
			schema: "hobo.registry.bundle-manifest/v1",
			name: "kv-cache",
			version: "1.0.0",
			provider: "cloudflare",
			ports: ["hobo:kv"],
			manifestDigest: bundleManifestDigest(manifest),
		},
	});
});

it("reads the recorded provenance statement and binds it to the recorded manifest", async () => {
	const statement = recordedBody(PROVENANCE_PATH);
	const { manifest, fact } = ingestRecorded();
	const { manifestDigest } = fact.data;

	expect(parseProvenanceStatement(statement)).toEqual({
		ok: true,
		statement: {
			statementType: "https://in-toto.io/Statement/v1",
			subject: [
				{
					name: "kv-cache@1.0.0",
					sha256: manifestDigest.replace("sha256:", ""),
				},
			],
			predicateType: "https://slsa.dev/provenance/v1",
			predicate: {
				builderId: "https://builder.example/hobo",
				buildType: "https://builder.example/hobo/bundle@v1",
			},
		},
	});
	expect(
		await verifyBundleProvenance({
			manifest,
			statement,
			...(await publisherAttestation(manifestDigest)),
		}),
	).toEqual({ status: "verified", manifestDigest, signedBy: PUBLISHER });
});
