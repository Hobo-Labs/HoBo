import { describe, expect, it } from "vitest";
import {
	createInMemoryKms,
	JwtSvidIssuer,
	verifyJwtWithJwks,
} from "../../src/index.js";
import pact from "../pacts/auth-jwks-issuer.pact.json" with { type: "json" };

const ISSUER_URL = "https://identity.yard.example";
const ACTIVE_KEY = "yard-genesis-2026-06";
const ROLLOVER_KEY = "yard-rollover-2026-07";
const AUDIENCE = "yard-gateway";
const NOW = 1_782_399_600;

function sign(issuer: JwtSvidIssuer) {
	return issuer.signJwtSvid({
		sub: "spiffe://yard/tenant-a/bindle/orders-api/agent/deployer",
		aud: AUDIENCE,
		tenant: "tenant-a",
		parentPrincipal: { kind: "user", id: "owner-1" },
		codeVersion: { digest: `sha256:${"a".repeat(64)}`, version: "1.0.0" },
		scope: [],
		iat: NOW,
		nbf: NOW,
		exp: NOW + 600,
	});
}

describe("JWKS issuer Pact", () => {
	it.each(pact.interactions)("$description", async ({ request, response }) => {
		const kms = createInMemoryKms();
		kms.generateRsaKey(ACTIVE_KEY);
		const active = new JwtSvidIssuer({
			issuerUrl: ISSUER_URL,
			kms,
			activeKeyId: ACTIVE_KEY,
			jwksKeyIds: [ACTIVE_KEY],
		});
		const rolled = active.rotateSigningKey(ROLLOVER_KEY);

		expect(rolled.discovery().jwks_uri).toBe(`${ISSUER_URL}${request.path}`);
		const jwks = rolled.jwks();
		expect(
			jwks.keys.map(({ kid, kty, use, alg }) => ({ kid, kty, use, alg })),
		).toEqual(response.body.keys);
		expect(jwks.keys.flatMap(Object.keys)).not.toContain("d");
		for (const issuer of [active, rolled]) {
			await expect(
				verifyJwtWithJwks(await sign(issuer), jwks, {
					issuer: ISSUER_URL,
					audience: AUDIENCE,
					now: NOW,
				}),
			).resolves.toMatchObject({ header: { kid: issuer.activeKeyId } });
		}
	});
});
