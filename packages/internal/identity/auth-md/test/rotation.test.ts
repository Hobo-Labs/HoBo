import { describe, expect, it } from "vitest";

import type { ClaimedAgentPrincipal } from "../src/index.js";
import {
	assertManagementAccess,
	createSensitive,
	discloseSensitive,
	discoverAuthMd,
	isWorkClaimedByHumanWithRevokedAgent,
	JWT_BEARER_GRANT_TYPE,
	parseInstant,
	planeSnapshot,
	registerAnonymousAgent,
	requiresRotation,
	revokeAgentPrincipal,
	rotateAgentCredentials,
} from "../src/index.js";
import {
	binding,
	FAKE_ACCESS_TOKEN,
	ISSUER,
	OWNER_EMAIL,
	pactWorld,
	RESOURCE,
	STATES,
	scopes,
} from "./fixtures.js";

const at = (iso: string) => () => new Date(iso);
const POST_CLAIM_ASSERTION =
	"fixture-identity-assertion-v2-not-a-real-credential";

async function claimedWorld() {
	const world = pactWorld([STATES.accepting]);
	const discovery = await discoverAuthMd({
		port: world.port,
		resource: RESOURCE,
	});
	const registration = await registerAnonymousAgent({
		port: world.port,
		discovery,
		binding: binding(),
		requestedScopes: scopes("repo:read"),
	});
	const principal: ClaimedAgentPrincipal = {
		registrationRef: registration.registrationRef,
		phase: "human-bound",
		humanSubject: OWNER_EMAIL,
		binding: registration.binding,
		preClaimScopes: registration.preClaimScopes,
		postClaimScopes: scopes("repo:read", "issues:write"),
		claimedAt: parseInstant("2026-08-08T12:05:00.000Z"),
		rotateAfterInfrastructureClaim: true,
		rotationSatisfied: false,
	};
	const credential = {
		identityAssertion: createSensitive(
			"identity-assertion",
			POST_CLAIM_ASSERTION,
			"post-claim-assertion",
		),
		expiresAt: parseInstant("2026-08-08T14:00:00.000Z"),
	};
	return { world, discovery, registration, principal, credential };
}

describe("rotation forced by infrastructure claim", () => {
	it("requires rotation once infrastructure becomes owner-controlled", async () => {
		const { principal } = await claimedWorld();
		expect(requiresRotation(principal, "temporary")).toBe(false);
		expect(requiresRotation(principal, "owner-controlled")).toBe(true);
		expect(() =>
			assertManagementAccess({ principal, infrastructure: "owner-controlled" }),
		).toThrowError(
			expect.objectContaining({ code: "AUTHMD_ROTATION_REQUIRED" }),
		);
	});

	it("revokes the old access token, exchanges the post-claim assertion, and allows management access", async () => {
		const { world, discovery, registration, principal, credential } =
			await claimedWorld();
		world.enter(STATES.active, STATES.claimedActive);
		const current = createSensitive(
			"access-token",
			FAKE_ACCESS_TOKEN,
			"current-token",
		);

		const outcome = await rotateAgentCredentials({
			port: world.port,
			discovery,
			registration,
			principal,
			credential,
			currentAccessToken: current,
			now: at("2026-08-08T12:30:00.000Z"),
		});

		expect(world.unmatched).toEqual([]);
		expect(world.calls.slice(-2)).toEqual([
			{
				method: "POST",
				url: `${ISSUER}/oauth2/revoke`,
				body: { token: FAKE_ACCESS_TOKEN, token_type_hint: "access_token" },
			},
			{
				method: "POST",
				url: `${ISSUER}/oauth2/token`,
				body: {
					grant_type: JWT_BEARER_GRANT_TYPE,
					assertion: POST_CLAIM_ASSERTION,
					resource: `${RESOURCE}/`,
				},
			},
		]);
		expect(outcome.accessToken.scopes).toEqual(["repo:read", "issues:write"]);
		expect(discloseSensitive(outcome.accessToken.accessToken)).toBe(
			"fixture-post-claim-access-token-not-a-real-credential",
		);
		expect(outcome.rotation.previousAccessTokenLocator).toBe(current.locator);
		expect(outcome.rotation.currentAccessTokenLocator).not.toBe(
			current.locator,
		);
		expect(() => discloseSensitive(current)).toThrow(
			"sensitive material is not available for this reference",
		);
		expect(() =>
			assertManagementAccess({
				principal: outcome.principal,
				infrastructure: "owner-controlled",
			}),
		).not.toThrow();
	});

	it("skips the requirement when the principal opted out", async () => {
		const { principal } = await claimedWorld();
		expect(
			requiresRotation(
				{ ...principal, rotateAfterInfrastructureClaim: false },
				"owner-controlled",
			),
		).toBe(false);
	});
});

describe("revocation", () => {
	it("revokes the live access token, forgets the assertion, and moves to revoked", async () => {
		const { world, discovery, principal, credential } = await claimedWorld();
		world.enter(STATES.active);
		const token = createSensitive("access-token", FAKE_ACCESS_TOKEN, "token");

		const revoked = await revokeAgentPrincipal({
			principal,
			credential,
			accessToken: { port: world.port, discovery, token },
		});

		expect(world.unmatched).toEqual([]);
		expect(revoked.phase).toBe("revoked");
		expect(() => discloseSensitive(token)).toThrow(
			"sensitive material is not available for this reference",
		);
		expect(() => discloseSensitive(credential.identityAssertion)).toThrow(
			"sensitive material is not available for this reference",
		);
		expect(() =>
			assertManagementAccess({
				principal: revoked,
				infrastructure: "owner-controlled",
			}),
		).toThrowError(expect.objectContaining({ code: "AUTHMD_REVOKED" }));
	});

	it("refuses to revoke twice", async () => {
		const { principal } = await claimedWorld();
		const revoked = await revokeAgentPrincipal({ principal });

		await expect(
			revokeAgentPrincipal({ principal: revoked as never }),
		).rejects.toMatchObject({ code: "AUTHMD_REVOKED" });
	});
});

describe("the safe outcome: work claimed by the human, agent revoked", () => {
	it("is representable and grants the agent nothing", async () => {
		const { principal } = await claimedWorld();
		const revoked = await revokeAgentPrincipal({ principal });
		const snapshot = planeSnapshot(
			"authenticated",
			"revoked",
			"owner-controlled",
		);

		expect(isWorkClaimedByHumanWithRevokedAgent(snapshot)).toBe(true);
		expect(() =>
			assertManagementAccess({
				principal: revoked,
				infrastructure: snapshot.infrastructure,
			}),
		).toThrowError(expect.objectContaining({ code: "AUTHMD_REVOKED" }));
	});
});
