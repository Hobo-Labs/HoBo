import { once } from "node:events";
import { createServer } from "node:http";
import { createInMemoryKms, JwtSvidIssuer } from "@hobo/identity-core";
import {
	BUNDLE_MANIFEST_SCHEMA,
	type BundleManifest,
	bundleManifestDigest,
} from "@hobo/registry";
import { LISTINGS_PATH } from "@hobo/registry/marketplace";

const DAY = 86_400;

export async function openMarketplaceRegistry(
	tenant: string,
	organization: string,
) {
	const now = Math.floor(Date.now() / 1000);
	const kms = createInMemoryKms();
	kms.generateRsaKey("one");
	const issuer = new JwtSvidIssuer({
		issuerUrl: "https://publisher.example",
		kms,
		activeKeyId: "one",
		jwksKeyIds: ["one"],
	});
	const signing = {
		issuer: issuer.issuerUrl,
		audience: "hobo-registry",
		subject: "spiffe://hobo/publisher",
		jwks: issuer.jwks(),
	};
	const listing = async (
		publisher: string,
		name: string,
		signed: string,
		provider = "cloudflare",
	) => {
		const manifest: BundleManifest = {
			schema: BUNDLE_MANIFEST_SCHEMA,
			name,
			version: "1.0.0",
			provider,
			capabilities: [{ port: "hobo:kv", features: [] }],
			description: "Original text",
		};
		const attestation = await issuer.signJwtSvid({
			sub: signing.subject,
			aud: signing.audience,
			tenant,
			parentPrincipal: { kind: "service", id: "publisher" },
			codeVersion: {
				digest: bundleManifestDigest({ ...manifest, description: signed }),
				version: "1",
			},
			scope: [],
			iat: now - DAY,
			nbf: now - DAY,
			exp: now + DAY,
		});
		return {
			publisher,
			name,
			version: "1.0.0",
			manifest,
			attestation,
			evidence: [],
			lifecycle: { state: "available" },
		};
	};
	const document = JSON.stringify({
		schema: "hobo.registry.listings/v1",
		listings: [
			await listing(
				"tools",
				"kv-cache",
				"Original text",
				"@hobo/cloud-cloudflare",
			),
			await listing("tools", "tampered", "Other text"),
			await listing("tools", "site-host", "Original text", "netlify"),
			await listing("inside", "house-queue", "Original text"),
		],
	});
	const state = { online: true, answer: document };
	const server = createServer((request, response) => {
		response
			.writeHead(state.online && request.url === LISTINGS_PATH ? 200 : 503)
			.end(state.answer);
	}).listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (address === null || !(address instanceof Object))
		throw new Error("no port");
	const publisher = { signing, builders: [] };
	return {
		state,
		registry: `http://127.0.0.1:${address.port}`,
		trust: {
			publishers: [
				{ ...publisher, id: "tools", name: "Tool Makers", tier: "verified" },
				{
					...publisher,
					id: "inside",
					name: "House Tools",
					tier: "enterprise-private",
					tenant,
					organization,
				},
			],
			reviewers: [],
		},
		close: () => server.close(),
	};
}
