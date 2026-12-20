import { describe, expect, it } from "vitest";

import type {
	AgentRegistration,
	ClaimPollResult,
	HumanAuthorization,
} from "../src/index.js";
import {
	assertBindingMatches,
	CLAIM_GRANT_TYPE,
	createSensitive,
	discloseSensitive,
	discoverAuthMd,
	initiateHumanClaim,
	parseInstant,
	pollHumanClaim,
	preClaimAgentPrincipalClaimRef,
	registerAnonymousAgent,
	resolveClaimScopes,
	toAgentPrincipalClaimRef,
} from "../src/index.js";
import {
	binding,
	FAKE_CLAIM_TOKEN,
	ISSUER,
	OWNER_EMAIL,
	type ProviderState,
	pactWorld,
	RESOURCE,
	STATES,
	scopes,
} from "./fixtures.js";

const at = (iso: string) => () => new Date(iso);
const BEFORE_EXPIRY = "2026-08-08T12:01:00.000Z";

async function claimed(requested = scopes("repo:read", "issues:write")) {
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
		requestedPostClaimScopes: requested,
		now: at("2026-08-08T12:00:00.000Z"),
	});
	const poll = (
		state: ProviderState,
		options: { now?: string; humanAuthorization?: HumanAuthorization } = {},
	): Promise<ClaimPollResult> => {
		world.enter(state);
		return pollHumanClaim({
			port: world.port,
			discovery,
			initiation,
			registration,
			now: at(options.now ?? BEFORE_EXPIRY),
			...(options.humanAuthorization !== undefined && {
				humanAuthorization: options.humanAuthorization,
			}),
		});
	};
	return { world, registration, initiation, poll };
}

const HUMAN_WIDENING: HumanAuthorization = {
	authorizedScopes: scopes("issues:write"),
	authorizedBy: OWNER_EMAIL,
	authorizedAt: parseInstant("2026-08-08T12:00:30.000Z"),
};

describe("claim initiation", () => {
	it("sends the claim token and the human's email, and keeps the user code opaque", async () => {
		const { world, initiation } = await claimed();

		expect(world.unmatched).toEqual([]);
		expect(world.calls.at(-1)).toEqual({
			method: "POST",
			url: `${ISSUER}/agent/identity/claim`,
			body: { claim_token: FAKE_CLAIM_TOKEN, email: OWNER_EMAIL },
		});
		expect(initiation.claimAttemptRef).toBe("cla_01H8XABCDEF");
		expect(initiation.humanSubject).toBe(OWNER_EMAIL);
		expect(initiation.claimUrl.startsWith(`${ISSUER}/login`)).toBe(true);
		expect(initiation.intervalSeconds).toBe(5);
		expect(initiation.expiresAt).toBe("2026-08-08T12:10:00.000Z");
		expect(discloseSensitive(initiation.userCode)).toBe("123456");
		expect(JSON.stringify(initiation)).not.toContain("123456");
	});

	it("refuses post-claim scopes the service never offered", async () => {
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

		await expect(
			initiateHumanClaim({
				port: world.port,
				registration,
				email: OWNER_EMAIL,
				requestedPostClaimScopes: scopes("admin:all"),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_SCOPE_WIDENING_DENIED" });
	});

	it("refuses to start a ceremony without a human email", async () => {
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

		await expect(
			initiateHumanClaim({
				port: world.port,
				registration,
				email: "not-an-email",
				requestedPostClaimScopes: scopes("repo:read"),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_METADATA_INVALID" });
	});
});

describe("claim polling through the token endpoint", () => {
	it("polls with the claim grant and reports pending at the server's interval", async () => {
		const { world, poll } = await claimed();

		await expect(poll(STATES.claimPending)).resolves.toEqual({
			status: "pending",
			retryAfterSeconds: 5,
		});
		expect(world.unmatched).toEqual([]);
		expect(world.calls.at(-1)).toEqual({
			method: "POST",
			url: `${ISSUER}/oauth2/token`,
			body: { grant_type: CLAIM_GRANT_TYPE, claim_token: FAKE_CLAIM_TOKEN },
		});
	});

	it("binds the principal to the human and returns the post-claim assertion", async () => {
		const { world, poll } = await claimed();

		const result = await poll(STATES.claimCompleted, {
			humanAuthorization: HUMAN_WIDENING,
		});
		if (result.status !== "claimed") throw new Error("expected claimed");

		expect(world.unmatched).toEqual([]);
		expect(result.principal).toMatchObject({
			registrationRef: "reg_01H8XABCDEF",
			phase: "human-bound",
			humanSubject: OWNER_EMAIL,
			preClaimScopes: ["repo:read"],
			postClaimScopes: ["repo:read", "issues:write"],
			rotateAfterInfrastructureClaim: true,
			rotationSatisfied: false,
		});
		expect(discloseSensitive(result.credential.identityAssertion)).toBe(
			"fixture-identity-assertion-v2-not-a-real-credential",
		);
		expect(result.credential.expiresAt).toBe("2026-08-08T14:00:00.000Z");
	});

	it("rejects a claim that widens scopes without the human's authorization", async () => {
		const { poll } = await claimed();

		await expect(poll(STATES.claimCompleted)).rejects.toMatchObject({
			code: "AUTHMD_SCOPE_WIDENING_DENIED",
		});
	});

	it("fails closed once the claim window has closed locally", async () => {
		const { world, poll } = await claimed();
		const before = world.calls.length;

		await expect(
			poll(STATES.claimPending, { now: "2026-08-08T12:10:00.000Z" }),
		).rejects.toMatchObject({ code: "AUTHMD_CLAIM_EXPIRED" });
		expect(world.calls).toHaveLength(before);
	});

	it("fails closed when the service reports expired_token", async () => {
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
			requestedPostClaimScopes: scopes("repo:read"),
			now: at("2026-08-08T12:00:00.000Z"),
		});
		world.enter(STATES.claimClosed);

		await expect(
			pollHumanClaim({
				port: world.port,
				discovery,
				initiation,
				registration: withClaimToken(
					registration,
					"fixture-expired-claim-token-not-a-real-credential",
				),
				now: at(BEFORE_EXPIRY),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_CLAIM_EXPIRED" });
		expect(world.unmatched).toEqual([]);
	});
});

describe("scope resolution", () => {
	it("passes scopes at or below the pre-claim set", () => {
		expect(
			resolveClaimScopes({
				preClaimScopes: scopes("repo:read", "issues:write"),
				grantedScopes: scopes("repo:read"),
			}),
		).toEqual(["repo:read"]);
	});

	it("denies widening when the authorization does not name the added scope", () => {
		expect(() =>
			resolveClaimScopes({
				preClaimScopes: scopes("repo:read"),
				grantedScopes: scopes("repo:read", "admin:all"),
				humanAuthorization: HUMAN_WIDENING,
			}),
		).toThrowError(
			expect.objectContaining({ code: "AUTHMD_SCOPE_WIDENING_DENIED" }),
		);
	});
});

describe("ClaimBundle pointers", () => {
	it("builds a pre-claim pointer with empty post-claim scopes", async () => {
		const { registration } = await claimed();

		expect(preClaimAgentPrincipalClaimRef(registration)).toEqual({
			protocol: "auth.md",
			registrationRef: "reg_01H8XABCDEF",
			preClaimScopes: ["repo:read"],
			postClaimScopes: [],
			rotateAfterInfrastructureClaim: true,
		});
	});

	it("builds a claimed pointer that keeps both scope sets visible", async () => {
		const { poll } = await claimed();
		const result = await poll(STATES.claimCompleted, {
			humanAuthorization: HUMAN_WIDENING,
		});
		if (result.status !== "claimed") throw new Error("expected claimed");

		expect(toAgentPrincipalClaimRef(result.principal)).toEqual({
			protocol: "auth.md",
			registrationRef: "reg_01H8XABCDEF",
			preClaimScopes: ["repo:read"],
			postClaimScopes: ["repo:read", "issues:write"],
			rotateAfterInfrastructureClaim: true,
		});
	});
});

describe("binding enforcement", () => {
	it("refuses a call arriving under a different tenant", () => {
		expect(() =>
			assertBindingMatches(
				binding(),
				binding({ tenantId: "tenant-other" }),
				"reg_01H8XABCDEF",
			),
		).toThrowError(
			expect.objectContaining({ code: "AUTHMD_ASSERTION_INVALID" }),
		);
	});

	it("accepts an identical four-part binding", () => {
		expect(() =>
			assertBindingMatches(binding(), binding(), "reg_01H8XABCDEF"),
		).not.toThrow();
	});
});

function missingClaim(): never {
	throw new Error("registration carried no claim grant");
}

function withClaimToken(
	registration: AgentRegistration,
	token: string,
): AgentRegistration {
	const claim = registration.claim ?? missingClaim();
	return {
		...registration,
		claim: {
			...claim,
			claimToken: createSensitive("claim-token", token, "expired-claim-token"),
		},
	};
}
