import { describe, expect, it } from "vitest";

import {
	createSensitive,
	discloseSensitive,
	discoverAuthMd,
	exchangeAgentAccessToken,
	JWT_BEARER_GRANT_TYPE,
	parseInstant,
	registerAnonymousAgent,
	revokeAgentAccessToken,
} from "../src/index.js";
import {
	binding,
	FAKE_ACCESS_TOKEN,
	FAKE_IDENTITY_ASSERTION,
	ISSUER,
	pactWorld,
	RESOURCE,
	STATES,
	scopes,
} from "./fixtures.js";

const at = (iso: string) => () => new Date(iso);

async function registered() {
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
	return { world, discovery, registration };
}

describe("identity assertion exchange", () => {
	it("posts the jwt-bearer grant with the assertion and the resource", async () => {
		const { world, discovery, registration } = await registered();
		world.enter(STATES.active);

		const token = await exchangeAgentAccessToken({
			port: world.port,
			discovery,
			registration,
			now: at("2026-08-08T12:30:00.000Z"),
		});

		expect(world.unmatched).toEqual([]);
		expect(world.calls.at(-1)).toEqual({
			method: "POST",
			url: `${ISSUER}/oauth2/token`,
			body: {
				grant_type: JWT_BEARER_GRANT_TYPE,
				assertion: FAKE_IDENTITY_ASSERTION,
				resource: `${RESOURCE}/`,
			},
		});
		expect(discloseSensitive(token.accessToken)).toBe(FAKE_ACCESS_TOKEN);
		expect(token.scopes).toEqual(["repo:read"]);
		expect(token.expiresAt).toBe("2026-08-08T13:30:00.000Z");
		expect(JSON.stringify(token)).not.toContain(FAKE_ACCESS_TOKEN);
	});

	it("maps invalid_grant to a revoked registration", async () => {
		const { world, discovery, registration } = await registered();
		world.enter(STATES.revoked);

		await expect(
			exchangeAgentAccessToken({
				port: world.port,
				discovery,
				registration,
				credential: {
					identityAssertion: createSensitive(
						"identity-assertion",
						"fixture-identity-assertion-revoked-not-a-real-credential",
						"revoked-assertion",
					),
					expiresAt: parseInstant("2026-08-08T13:00:00.000Z"),
				},
				now: at("2026-08-08T12:30:00.000Z"),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_REVOKED" });
		expect(world.unmatched).toEqual([]);
	});

	it("refuses an assertion past assertion_expires without calling the server", async () => {
		const { world, discovery, registration } = await registered();
		const before = world.calls.length;

		await expect(
			exchangeAgentAccessToken({
				port: world.port,
				discovery,
				registration,
				now: at("2026-08-08T13:00:00.000Z"),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_ASSERTION_INVALID" });
		expect(world.calls).toHaveLength(before);
	});

	it("revokes an access token at the RFC 7009 endpoint", async () => {
		const { world, discovery } = await registered();
		world.enter(STATES.active);

		await revokeAgentAccessToken({
			port: world.port,
			discovery,
			accessToken: createSensitive("access-token", FAKE_ACCESS_TOKEN, "token"),
		});

		expect(world.unmatched).toEqual([]);
		expect(world.calls.at(-1)).toEqual({
			method: "POST",
			url: `${ISSUER}/oauth2/revoke`,
			body: { token: FAKE_ACCESS_TOKEN, token_type_hint: "access_token" },
		});
	});
});
