import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	type ActiveSvidRecord,
	createFixtureHostAttestor,
	createInMemoryKms,
	createInMemoryProviderStsExchange,
	createInMemoryVault,
	IdentityService,
	mintOidcFederationAssertion,
	TokenBroker,
} from "../src/index.js";
import type { JsonObject } from "../src/json.js";

const ISSUER_URL = "https://identity.yard.example";
const NOW = "2026-06-25T15:00:00.000Z";
const IMAGE_DIGEST =
	"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CODE_DIGEST =
	"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

// A fixture-only root credential. It is never shipped and only ever lives inside
// the in-memory vault; the secret-scan test below proves it never leaks out.
const FIXTURE_ROOT_SECRET = "fixture-root-credential-3f9a-DO-NOT-SHIP";

function launchMeasurement(overrides: JsonObject = {}) {
	return {
		runId: "run-20260625-identity-628",
		tenant: "tenant-a",
		parentPrincipal: { kind: "user", id: "user:platform-admin" },
		codeVersion: { digest: CODE_DIGEST, version: "git:628-identity" },
		componentImageDigest: IMAGE_DIGEST,
		hostId: "host-firecracker-1",
		issuedAt: "2026-06-25T14:59:30.000Z",
		expiresAt: "2026-06-25T15:01:00.000Z",
		nonce: "nonce-hobo-628",
		isolationTier: "firecracker-microvm",
		...overrides,
	};
}

async function issuedSvid(): Promise<{
	service: IdentityService;
	svid: ActiveSvidRecord;
}> {
	const service = new IdentityService({
		issuerUrl: ISSUER_URL,
		genesisKeyId: "yard-genesis-2026-07",
	});
	const attestor = createFixtureHostAttestor({ hostId: "host-firecracker-1" });
	const document = await attestor.createDocument({
		launchMeasurement: launchMeasurement(),
	});
	const result = await service.issueSvidFromAttestation({
		attestationDocument: document,
		requestedScope: {
			port: "database",
			resource: "shop.db",
			verbs: ["write", "read"],
		},
		audience: "hobo-broker",
		agentName: "deployer",
		hostPublicKeys: attestor.publicKeys(),
		knownImageDigests: [IMAGE_DIGEST],
		now: NOW,
	});
	if (result.status !== "issued")
		throw new Error(`expected issued, got ${result.status}`);
	return { service, svid: result.svid };
}

describe("identity + token events carry never-compact credential-audit retention", () => {
	it("identity.Issued retention is never-compacted", async () => {
		const { service } = await issuedSvid();
		const events = service.getAuditEvents();
		expect(events).toHaveLength(1);
		expect(events[0]?.type).toBe("identity.Issued");
		expect(events[0]?.retention.neverCompact).toBe(true);
		expect(events[0]?.retention.class).toBe("security-audit");
	});

	it("token.Granted retention is never-compacted and shares the identity retention object", async () => {
		const { svid, service } = await issuedSvid();
		const broker = new TokenBroker({
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
		});
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-42",
			now: NOW,
		});
		expect(granted.status).toBe("granted");
		const tokenEvent = broker.getAuditEvents()[0];
		const identityEvent = service.getAuditEvents()[0];
		expect(tokenEvent?.type).toBe("token.Granted");
		expect(tokenEvent?.retention.neverCompact).toBe(true);
		// same frozen retention descriptor as the identity events
		expect(tokenEvent?.retention).toBe(identityEvent?.retention);
	});
});

describe("token broker mints a per-deploy scoped token bound to the SVID", () => {
	it("mints a token bound to the SVID subject and scope, emitting token.Granted", async () => {
		const { svid } = await issuedSvid();
		const broker = new TokenBroker({
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
			ttlSeconds: 600,
		});
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-42",
			now: NOW,
		});
		expect(granted.status).toBe("granted");
		if (granted.status !== "granted") return;

		expect(granted.grant.svidSubject).toBe(svid.subject);
		expect(granted.grant.svidIdentityId).toBe(svid.identityId);
		expect(granted.grant.token.startsWith("hobotok_")).toBe(true);
		expect(granted.grant.expiresAt).toBe(
			new Date(Date.parse(NOW) + 600 * 1000).toISOString(),
		);
		expect(granted.events[0]?.type).toBe("token.Granted");
		expect(granted.events[0]?.data.svidSubject).toBe(svid.subject);
		expect(granted.events[0]?.data.tokenRef).toMatch(
			/^tokenref:\/\/broker\/grant\//,
		);

		// deterministic: the same binding mints the same fixture token
		const broker2 = new TokenBroker({
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
			ttlSeconds: 600,
		});
		const again = broker2.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-42",
			now: NOW,
		});
		expect(again.status === "granted" && again.grant.token).toBe(
			granted.grant.token,
		);
	});

	it("rejects a broker scope the SVID does not authorize (no widening past the SVID)", async () => {
		const { svid } = await issuedSvid();
		const broker = new TokenBroker({
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
		});
		const denied = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "delete" },
			deployId: "deploy-42",
			now: NOW,
		});
		expect(denied.status).toBe("denied");
		if (denied.status !== "denied") return;
		expect(denied.reason).toBe("scope-not-authorized-by-svid");
		expect(broker.getAuditEvents()).toHaveLength(0);
	});

	it("emits token.Used and token.Revoked over the grant lifecycle", async () => {
		const { svid } = await issuedSvid();
		const broker = new TokenBroker({
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
		});
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "read" },
			deployId: "deploy-7",
			now: NOW,
		});
		if (granted.status !== "granted") throw new Error("expected granted");

		const used = broker.useToken({ grantId: granted.grant.grantId, now: NOW });
		expect(used.status).toBe("used");
		expect(used.events[0]?.type).toBe("token.Used");

		const revoked = broker.revokeToken({
			grantId: granted.grant.grantId,
			reason: "deploy-complete",
			now: NOW,
		});
		expect(revoked.status).toBe("revoked");
		expect(revoked.events[0]?.type).toBe("token.Revoked");

		const afterRevoke = broker.useToken({
			grantId: granted.grant.grantId,
			now: NOW,
		});
		expect(afterRevoke.status).toBe("denied");
		if (afterRevoke.status === "denied")
			expect(afterRevoke.reason).toBe("grant-revoked");

		const regrant = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "read" },
			deployId: "deploy-7",
			now: NOW,
		});
		expect(regrant).toMatchObject({
			status: "denied",
			reason: "grant-revoked",
		});
	});

	it("keeps the authorized scope and refuses an unparseable clock", async () => {
		const { svid } = await issuedSvid();
		const broker = new TokenBroker({
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
			ttlSeconds: 60,
		});
		const scope = { port: "database", resource: "shop.db", action: "read" };
		const granted = broker.grantForDeploy({
			svid,
			scope,
			deployId: "deploy-8",
			now: NOW,
		});
		if (granted.status !== "granted") throw new Error("expected granted");
		scope.resource = "billing.db";
		scope.action = "delete";
		expect(broker.getGrant(granted.grant.grantId)?.scope).toEqual({
			port: "database",
			resource: "shop.db",
			action: "read",
		});
		expect(
			broker.useToken({ grantId: granted.grant.grantId, now: "garbage" }),
		).toMatchObject({ status: "denied", reason: "invalid-time" });
		expect(
			broker.grantForDeploy({
				svid,
				scope: { port: "database", resource: "shop.db", action: "read" },
				deployId: "deploy-9",
				now: "garbage",
			}),
		).toMatchObject({ status: "denied", reason: "invalid-time" });
	});
});

describe("secret-scan: no static vaulted secret leaks outside the vault", () => {
	it("the minted token, grant record, and every emitted event exclude the root secret", async () => {
		const { svid } = await issuedSvid();
		const broker = new TokenBroker({
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
		});
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-42",
			now: NOW,
		});
		if (granted.status !== "granted") throw new Error("expected granted");
		broker.useToken({ grantId: granted.grant.grantId, now: NOW });
		broker.revokeToken({
			grantId: granted.grant.grantId,
			reason: "done",
			now: NOW,
		});

		const surface = JSON.stringify({
			grant: granted.grant,
			events: broker.getAuditEvents(),
		});
		// The raw root credential must never cross the vault boundary.
		expect(surface.includes(FIXTURE_ROOT_SECRET)).toBe(false);
		// What crosses is a non-secret reference and one-way-derived material.
		expect(granted.grant.vaultReference).toBe("tokenref://vault/root-1");
		expect(granted.grant.token).not.toContain(FIXTURE_ROOT_SECRET);
	});
});

describe("S3-03: keyless provider-STS token exchange (oidc-federation)", () => {
	const ASSERTION_KID = "yard-oidc-1";
	const kms = createInMemoryKms();
	kms.generateRsaKey(ASSERTION_KID);
	const signer = { kms, keyId: ASSERTION_KID };
	const trustedJwks = { keys: [kms.publicJwk(ASSERTION_KID)] };

	function exchange(
		options: { available?: boolean; ttlSeconds?: number } = {},
	) {
		return createInMemoryProviderStsExchange({
			provider: "object-host",
			audience: "object-host",
			issuer: ISSUER_URL,
			jwks: trustedJwks,
			ttlSeconds: options.ttlSeconds ?? 600,
			available: options.available ?? true,
		});
	}

	function stsBroker(
		options: { available?: boolean; ttlSeconds?: number } = {},
	) {
		return new TokenBroker({
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "object-host",
			issuer: ISSUER_URL,
			federation: { sts: exchange(options), signer },
		});
	}

	const SUBJECT = "spiffe://yard/tenant-a/agent/deployer";
	const SCOPE = {
		port: "database",
		resource: "shop.db",
		action: "read",
	} as const;

	function assertionToken(
		overrides: { signer?: typeof signer; issuer?: string } = {},
	) {
		return mintOidcFederationAssertion({
			issuer: overrides.issuer ?? ISSUER_URL,
			subject: SUBJECT,
			audience: "object-host",
			scope: SCOPE,
			now: NOW,
			signer: overrides.signer ?? signer,
			ttlSeconds: 120,
		}).token;
	}

	function exchangeToken(oidcToken: string, now = NOW) {
		return exchange().exchange({
			oidcToken,
			audience: "object-host",
			subject: SUBJECT,
			scope: SCOPE,
			now,
		});
	}

	function encodeSegment(value: JsonObject): string {
		return Buffer.from(JSON.stringify(value)).toString("base64url");
	}

	it("mints a scoped provider token via the OIDC-federation exchange, no static secret", async () => {
		const { svid } = await issuedSvid();
		const broker = stsBroker();
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-42",
			now: NOW,
		});
		expect(granted.status).toBe("granted");
		if (granted.status !== "granted") return;

		// Keyless: the credential came from the exchange, not the vaulted static key.
		expect(granted.grant.credentialSource).toBe("oidc-federation");
		expect(granted.grant.token.startsWith("providertok_")).toBe(true);
		expect(granted.grant.token.startsWith("hobotok_")).toBe(false);
		expect(granted.grant.providerTokenRef).toBe(
			"tokenref://provider/object-host/shop.db/write/0",
		);
		expect(broker.brokeredCounts).toEqual({ federated: 1, fallback: 0 });

		// The vaulted root secret never crosses the boundary on the federated path.
		const surface = JSON.stringify({
			grant: granted.grant,
			events: broker.getAuditEvents(),
		});
		expect(surface.includes(FIXTURE_ROOT_SECRET)).toBe(false);
	});

	it("keeps the brokered ratio ≥99% across a batch (NFR-005)", async () => {
		const { svid } = await issuedSvid();
		const broker = stsBroker();
		for (let i = 0; i < 100; i += 1) {
			const granted = broker.grantForDeploy({
				svid,
				scope: { port: "database", resource: "shop.db", action: "read" },
				deployId: `deploy-batch-${i}`,
				now: NOW,
			});
			expect(granted.status).toBe("granted");
		}
		expect(broker.brokeredCounts.federated).toBe(100);
		expect(broker.brokeredRatio()).toBeGreaterThanOrEqual(0.99);
	});

	it("rejects an expired exchanged token (past-TTL grant cannot be used)", async () => {
		const { svid } = await issuedSvid();
		const broker = stsBroker({ ttlSeconds: 600 });
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "read" },
			deployId: "deploy-exp",
			now: NOW,
		});
		if (granted.status !== "granted") throw new Error("expected granted");
		expect(granted.grant.credentialSource).toBe("oidc-federation");

		const afterExpiry = new Date(Date.parse(NOW) + 601 * 1000).toISOString();
		const used = broker.useToken({
			grantId: granted.grant.grantId,
			now: afterExpiry,
		});
		expect(used.status).toBe("denied");
		if (used.status === "denied") expect(used.reason).toBe("grant-expired");
	});

	it("the STS itself rejects a stale OIDC assertion (no token minted from expired input)", () => {
		const stale = new Date(Date.parse(NOW) + 121 * 1000).toISOString();
		expect(exchangeToken(assertionToken(), stale)).toMatchObject({
			status: "rejected",
			reason: "oidc-assertion-expired",
		});
		expect(exchangeToken(assertionToken())).toMatchObject({
			status: "exchanged",
		});
	});

	it("refuses an assertion whose claims were rewritten under the original signature", () => {
		const [header, , signature] = assertionToken().split(".");
		const forged = encodeSegment({
			iss: ISSUER_URL,
			sub: SUBJECT,
			aud: "object-host",
			nbf: Math.floor(Date.parse(NOW) / 1000),
			exp: Math.floor(Date.parse(NOW) / 1000) + 86_400,
		});
		expect(exchangeToken(`${header}.${forged}.${signature}`)).toMatchObject({
			status: "rejected",
			reason: "untrusted-oidc-assertion",
		});
	});

	it("refuses an unsigned or HS256-confused assertion", () => {
		const [, payload] = assertionToken().split(".");
		const none = encodeSegment({ alg: "none", kid: ASSERTION_KID });
		expect(exchangeToken(`${none}.${payload}.`)).toMatchObject({
			status: "rejected",
		});
		const hs = encodeSegment({ alg: "HS256", kid: ASSERTION_KID });
		const mac = createHmac("sha256", JSON.stringify(trustedJwks.keys[0]))
			.update(`${hs}.${payload}`)
			.digest("base64url");
		expect(exchangeToken(`${hs}.${payload}.${mac}`)).toMatchObject({
			status: "rejected",
			reason: "untrusted-oidc-assertion",
		});
	});

	it("refuses an assertion signed by a key outside the trusted issuer set", () => {
		const rogue = createInMemoryKms();
		rogue.generateRsaKey(ASSERTION_KID);
		expect(
			exchangeToken(
				assertionToken({ signer: { kms: rogue, keyId: ASSERTION_KID } }),
			),
		).toMatchObject({ status: "rejected", reason: "untrusted-oidc-assertion" });
		expect(
			exchangeToken(assertionToken({ issuer: "https://rogue.example" })),
		).toMatchObject({ status: "rejected", reason: "issuer-not-trusted" });
	});

	it("falls back to the bounded static key only when federation is unavailable", async () => {
		const { svid } = await issuedSvid();
		const broker = stsBroker({ available: false });
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-fallback",
			now: NOW,
		});
		expect(granted.status).toBe("granted");
		if (granted.status !== "granted") return;

		expect(granted.grant.credentialSource).toBe("vault-static-key");
		expect(granted.grant.token.startsWith("hobotok_")).toBe(true);
		expect(granted.grant.providerTokenRef).toBeUndefined();
		expect(broker.brokeredCounts).toEqual({ federated: 0, fallback: 1 });
	});
});

describe("rotation narrows scope (accepts an equal-or-narrower scope)", () => {
	it("accepts a narrowing rotation inside the renewal grace window", async () => {
		const service = new IdentityService({
			issuerUrl: ISSUER_URL,
			genesisKeyId: "yard-genesis-2026-07",
			ttlSeconds: 900,
			renewalGraceSeconds: 300,
		});
		const attestor = createFixtureHostAttestor({
			hostId: "host-firecracker-1",
		});
		const document = await attestor.createDocument({
			launchMeasurement: launchMeasurement(),
		});
		const issued = await service.issueSvidFromAttestation({
			attestationDocument: document,
			requestedScope: {
				port: "database",
				resource: "shop.db",
				verbs: ["write", "read"],
			},
			audience: "hobo-gateway",
			agentName: "deployer",
			hostPublicKeys: attestor.publicKeys(),
			knownImageDigests: [IMAGE_DIGEST],
			now: NOW,
		});
		if (issued.status !== "issued") throw new Error("expected issued");

		const narrowed = await service.rotateSvidWithScope({
			identityId: issued.svid.identityId,
			requestedScope: {
				port: "database",
				resource: "shop.db",
				verbs: ["read"],
			},
			now: "2026-06-25T15:14:30.000Z",
		});
		expect(narrowed.status).toBe("rotated");
		if (narrowed.status !== "rotated") return;
		expect(narrowed.svid.scope).toEqual([
			{ port: "database", resource: "shop.db", verbs: ["read"] },
		]);
		expect(narrowed.events[0]?.tenant).toBe("tenant-a");
		const auth = await service.authenticateAtGateway({
			token: narrowed.token,
			audience: "hobo-gateway",
			now: "2026-06-25T15:14:30.000Z",
		});
		expect(auth).toMatchObject({
			status: "authenticated",
			tenant: "tenant-a",
			scope: [{ port: "database", resource: "shop.db", verbs: ["read"] }],
		});
		for (const now of ["not-a-date", "2027-01-01T00:00:00.000Z"])
			expect(
				(
					await service.authenticateAtGateway({
						token: issued.token,
						audience: "hobo-gateway",
						now,
					})
				).status,
			).toBe("denied");
	});
});
