import { once } from "node:events";
import { createServer } from "node:http";
import { stableDigest } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { createInMemoryKms, JwtSvidIssuer } from "@hobo/identity-core";
import {
	BUNDLE_MANIFEST_SCHEMA,
	type BundleManifest,
	bundleManifestDigest,
} from "@hobo/registry";
import {
	type EvidenceRecord,
	evidenceDigest,
	httpListingSource,
	LISTINGS_PATH,
	parseMarketplaceTrust,
} from "@hobo/registry/marketplace";

const DAY = 86_400;
const BUILDER = "https://builder.example/hobo";
const AUDIENCE = "hobo-registry";

function signer(id: string, now: number) {
	const kms = createInMemoryKms();
	kms.generateRsaKey(id);
	const issuer = new JwtSvidIssuer({
		issuerUrl: `https://${id}.example`,
		kms,
		activeKeyId: id,
		jwksKeyIds: [id],
	});
	const subject = `spiffe://hobo/${id}`;
	return {
		signing: {
			issuer: issuer.issuerUrl,
			audience: AUDIENCE,
			subject,
			jwks: issuer.jwks(),
		},
		sign: (digest: string) =>
			issuer.signJwtSvid({
				sub: subject,
				aud: AUDIENCE,
				tenant: "acme",
				parentPrincipal: { kind: "service", id },
				codeVersion: { digest, version: "1" },
				scope: [],
				exp: now + 30 * DAY,
				nbf: now - 30 * DAY,
				iat: now - 30 * DAY,
			}),
	};
}

type Offer = Readonly<{
	publisher: "acme" | "initech";
	name: string;
	description: string;
	port?: string;
	reviews?: Partial<Record<EvidenceRecord["kind"], number>>;
	signed?: string;
	lifecycle?: JsonObject;
}>;

export async function openSignedRegistry(
	nowMs: number,
	organization: string,
	offers: readonly Offer[],
) {
	const now = nowMs / 1000;
	const signers = {
		acme: signer("acme", now),
		initech: signer("initech", now),
	};
	const builder = signer("builder", now);
	const lab = signer("lab", now);

	async function listing({
		publisher,
		name,
		description,
		port = "hobo:kv",
		reviews = { conformance: 20, "security-review": 20 },
		signed = description,
		lifecycle = { state: "available" },
	}: Offer) {
		const manifest: BundleManifest = {
			schema: BUNDLE_MANIFEST_SCHEMA,
			name,
			version: "1.0.0",
			provider: "cloudflare",
			capabilities: [{ port, features: ["ttl"] }],
			description,
		};
		const digest = bundleManifestDigest({ ...manifest, description: signed });
		const statement = {
			_type: "https://in-toto.io/Statement/v1",
			subject: [{ name, digest: { sha256: digest.slice(7) } }],
			predicateType: "https://slsa.dev/provenance/v1",
			predicate: {
				runDetails: { builder: { id: BUILDER } },
				buildDefinition: { buildType: `${BUILDER}/bundle@v1` },
			},
		};
		const evidence = await Promise.all(
			(["conformance", "security-review"] as const).flatMap((kind) => {
				const days = reviews[kind];
				if (days === undefined) return [];
				const record: EvidenceRecord = {
					schema: "hobo.registry.evidence/v1",
					kind,
					subject: digest,
					outcome: "passed",
					summary: "All checks passed.",
					issuedAt: now - 20 * DAY,
					expiresAt: now + days * DAY,
				};
				return [
					lab
						.sign(evidenceDigest(record))
						.then((attestation) => ({ record, attestation })),
				];
			}),
		);
		return {
			publisher,
			name,
			version: "1.0.0",
			manifest,
			attestation: await signers[publisher].sign(digest),
			provenance: {
				statement,
				attestation: await builder.sign(stableDigest(statement)),
			},
			evidence,
			lifecycle,
		};
	}

	const document = JSON.stringify({
		schema: "hobo.registry.listings/v1",
		listings: await Promise.all(offers.map(listing)),
	});
	const state = { online: true };
	const server = createServer((request, response) => {
		response
			.writeHead(state.online && request.url === LISTINGS_PATH ? 200 : 503)
			.end(document);
	}).listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (address === null || !(address instanceof Object))
		throw new Error("no port");

	const known = {
		builders: [{ id: BUILDER, signing: builder.signing }],
		identity: { verifiedAt: now - DAY, expiresAt: now + 90 * DAY },
	};
	return {
		state,
		listings: httpListingSource(`http://127.0.0.1:${address.port}`),
		trust: parseMarketplaceTrust({
			publishers: [
				{
					...known,
					id: "acme",
					name: "Acme Tools",
					tier: "verified",
					signing: signers.acme.signing,
				},
				{
					...known,
					id: "initech",
					name: "Initech Platform",
					tier: "enterprise-private",
					tenant: "acme",
					organization,
					signing: signers.initech.signing,
				},
			],
			reviewers: [
				{
					name: "HoBo Lab",
					kinds: ["conformance", "security-review"],
					signing: lab.signing,
				},
			],
		}),
		close: () => server.close(),
	};
}
