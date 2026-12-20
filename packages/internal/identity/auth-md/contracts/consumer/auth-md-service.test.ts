import { readFileSync } from "node:fs";
import {
	type PactDocument,
	pinnedSpecVocabulary,
	SpecDocumentPinError,
	specDocumentPactFailures,
} from "@hobo/testing-contract-harness";
import { describe, expect, it } from "vitest";

import {
	createSensitive,
	discoverAuthMd,
	exchangeAgentAccessToken,
	initiateHumanClaim,
	parseInstant,
	pollHumanClaim,
	registerAnonymousAgent,
	reRegisterAfterRevocation,
	revokeAgentAccessToken,
	revokeAgentPrincipal,
	rotateAgentCredentials,
} from "../../src/index.js";
import { authMdJsonObject, parseAuthMdJson } from "../../src/json.js";
import {
	binding,
	FAKE_ACCESS_TOKEN,
	OWNER_EMAIL,
	PACT,
	pactWorld,
	RESOURCE,
	STATES,
	scopes,
} from "../../test/fixtures.js";

const SPEC_DIR = new URL("../spec/", import.meta.url);
const SPEC = readFileSync(new URL("AUTH.md", SPEC_DIR), "utf8");
const PIN = authMdJsonObject(
	parseAuthMdJson(readFileSync(new URL("pin.json", SPEC_DIR), "utf8")),
	"pin",
);
const pin = {
	url: String(PIN.url),
	commit: String(PIN.commit),
	retrievedAt: String(PIN.retrievedAt),
	sha256: String(PIN.sha256),
};

const at = (iso: string) => () => new Date(iso);

describe("auth.md service pact", () => {
	it("names only routes and fields the pinned auth.md spec publishes", () => {
		expect(
			specDocumentPactFailures(PACT, pinnedSpecVocabulary(SPEC, pin)),
		).toEqual([]);
	});

	it("reports the invented wire format this package used to speak", () => {
		const invented: PactDocument = {
			...PACT,
			interactions: [
				{
					description: "registers through an invented endpoint",
					request: {
						method: "POST",
						path: "/agent/register",
						body: { binding: {} },
					},
					response: {
						status: 200,
						body: {
							registration_ref: "reg",
							poll_token: "token",
							anonymous_registration_endpoint: `${RESOURCE}/agent/register`,
						},
					},
				},
			],
		};

		expect(
			specDocumentPactFailures(invented, pinnedSpecVocabulary(SPEC, pin)).map(
				(failure) => failure.reason,
			),
		).toEqual(
			expect.arrayContaining([
				"POST /agent/register is not a route the spec names",
				"request field binding is not named by the spec",
				"200 response field registration_ref is not named by the spec",
				"200 response field poll_token is not named by the spec",
				"200 response field anonymous_registration_endpoint is not named by the spec",
			]),
		);
	});

	it("refuses a spec copy that drifted from the pin", () => {
		expect(() => pinnedSpecVocabulary(`${SPEC}\n`, pin)).toThrow(
			SpecDocumentPinError,
		);
	});

	it("is exercised end to end by the client, every interaction matched", async () => {
		const world = pactWorld([STATES.accepting, STATES.awaitingClaim]);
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
		const initiation = await initiateHumanClaim({
			port: world.port,
			registration,
			email: OWNER_EMAIL,
			requestedPostClaimScopes: scopes("repo:read", "issues:write"),
			now: at("2026-08-08T12:00:00.000Z"),
		});
		const poll = (state: (typeof STATES)[keyof typeof STATES]) => {
			world.enter(state);
			return pollHumanClaim({
				port: world.port,
				discovery,
				initiation,
				registration,
				humanAuthorization: {
					authorizedScopes: scopes("issues:write"),
					authorizedBy: OWNER_EMAIL,
					authorizedAt: parseInstant("2026-08-08T12:00:30.000Z"),
				},
				now: at("2026-08-08T12:01:00.000Z"),
			});
		};
		await poll(STATES.claimPending);
		const claimed = await poll(STATES.claimCompleted);
		if (claimed.status !== "claimed") throw new Error("expected claimed");

		world.enter(STATES.claimClosed);
		await expect(
			pollHumanClaim({
				port: world.port,
				discovery,
				initiation,
				registration: {
					...registration,
					claim: {
						claimEndpoint: initiation.claimUrl,
						expiresAt: initiation.expiresAt,
						claimToken: createSensitive(
							"claim-token",
							"fixture-expired-claim-token-not-a-real-credential",
							"expired",
						),
					},
				},
				now: at("2026-08-08T12:01:00.000Z"),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_CLAIM_EXPIRED" });

		world.enter(STATES.active, STATES.claimedActive);
		const preClaimToken = await exchangeAgentAccessToken({
			port: world.port,
			discovery,
			registration,
			now: at("2026-08-08T12:30:00.000Z"),
		});
		await rotateAgentCredentials({
			port: world.port,
			discovery,
			registration,
			principal: claimed.principal,
			credential: claimed.credential,
			currentAccessToken: preClaimToken.accessToken,
			now: at("2026-08-08T12:30:00.000Z"),
		});
		await revokeAgentAccessToken({
			port: world.port,
			discovery,
			accessToken: createSensitive("access-token", FAKE_ACCESS_TOKEN, "again"),
		});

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
						"revoked",
					),
					expiresAt: parseInstant("2026-08-08T13:00:00.000Z"),
				},
				now: at("2026-08-08T12:30:00.000Z"),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_REVOKED" });

		world.enter(STATES.noAnonymous);
		expect(
			(await discoverAuthMd({ port: world.port, resource: RESOURCE }))
				.anonymousRegistrationSupported,
		).toBe(false);

		world.enter(STATES.refusing);
		await expect(
			registerAnonymousAgent({
				port: world.port,
				discovery,
				binding: binding(),
				requestedScopes: scopes("repo:read"),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_REGISTRATION_UNSUPPORTED" });

		world.enter(STATES.replaced);
		await reRegisterAfterRevocation({
			revoked: await revokeAgentPrincipal({ principal: claimed.principal }),
			registration: {
				port: world.port,
				discovery,
				binding: binding(),
				requestedScopes: scopes("repo:read"),
			},
		});

		expect(world.unmatched).toEqual([]);
		expect(new Set(world.matched)).toEqual(
			new Set(PACT.interactions.map((candidate) => candidate.description)),
		);
	});
});
