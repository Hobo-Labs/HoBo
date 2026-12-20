import { describe, expect, it } from "vitest";

import {
	discloseSensitive,
	discoverAuthMd,
	registerAnonymousAgent,
	reRegisterAfterRevocation,
	revokeAgentPrincipal,
} from "../src/index.js";
import {
	AUTH_MD_URL,
	binding,
	FAKE_CLAIM_TOKEN,
	FAKE_IDENTITY_ASSERTION,
	ISSUER,
	OVERCLAIMING_AUTH_MD,
	type PactWorld,
	pactWorld,
	RESOURCE,
	STATES,
	scopes,
} from "./fixtures.js";

async function discovered(world: PactWorld) {
	return discoverAuthMd({ port: world.port, resource: RESOURCE });
}

describe("anonymous agent registration", () => {
	it("posts the spec's anonymous identity request and keeps the assertion opaque", async () => {
		const world = pactWorld([STATES.accepting]);
		const discovery = await discovered(world);
		const registration = await registerAnonymousAgent({
			port: world.port,
			discovery,
			binding: binding(),
			requestedScopes: scopes("repo:read"),
		});

		expect(world.unmatched).toEqual([]);
		expect(world.calls.at(-1)).toEqual({
			method: "POST",
			url: `${ISSUER}/agent/identity`,
			body: { type: "anonymous" },
		});
		expect(registration.registrationRef).toBe("reg_01H8XABCDEF");
		expect(registration.phase).toBe("pre-claim");
		expect(registration.preClaimScopes).toEqual(["repo:read"]);
		expect(registration.postClaimScopesOffered).toEqual([
			"repo:read",
			"issues:write",
		]);
		expect(discloseSensitive(registration.credential.identityAssertion)).toBe(
			FAKE_IDENTITY_ASSERTION,
		);
		expect(registration.claim?.claimEndpoint).toBe(
			`${ISSUER}/agent/identity/claim`,
		);
		expect(discloseSensitive(registration.claim?.claimToken ?? never())).toBe(
			FAKE_CLAIM_TOKEN,
		);
		expect(JSON.stringify(registration)).not.toContain(FAKE_IDENTITY_ASSERTION);
		expect(JSON.stringify(registration)).not.toContain(FAKE_CLAIM_TOKEN);
	});

	it("maps anonymous_not_enabled to an unsupported registration", async () => {
		const world = pactWorld([STATES.accepting]);
		const discovery = await discovered(world);
		world.enter(STATES.refusing);

		await expect(
			registerAnonymousAgent({
				port: world.port,
				discovery,
				binding: binding(),
				requestedScopes: scopes("repo:read"),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_REGISTRATION_UNSUPPORTED" });
		expect(world.unmatched).toEqual([]);
	});

	it("refuses registration when only the prose advertises it", async () => {
		const world = pactWorld([STATES.accepting], {
			documents: { [AUTH_MD_URL]: OVERCLAIMING_AUTH_MD },
		});
		const discovery = await discovered(world);
		const { identityEndpoint: _identityEndpoint, ...withoutEndpoint } =
			discovery;

		await expect(
			registerAnonymousAgent({
				port: world.port,
				discovery: {
					...withoutEndpoint,
					anonymousRegistrationSupported: false,
				},
				binding: binding(),
				requestedScopes: scopes("repo:read"),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_REGISTRATION_UNSUPPORTED" });
	});

	it("refuses scopes the metadata does not support, even if the prose lists them", async () => {
		const world = pactWorld([STATES.accepting], {
			documents: { [AUTH_MD_URL]: OVERCLAIMING_AUTH_MD },
		});
		const discovery = await discovered(world);

		await expect(
			registerAnonymousAgent({
				port: world.port,
				discovery,
				binding: binding(),
				requestedScopes: scopes("admin:all"),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_SCOPE_WIDENING_DENIED" });
	});

	it("refuses pre-claim scopes wider than what was requested", async () => {
		const world = pactWorld([STATES.accepting]);
		const discovery = await discovered(world);

		await expect(
			registerAnonymousAgent({
				port: world.port,
				discovery,
				binding: binding(),
				requestedScopes: scopes("issues:write"),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_SCOPE_WIDENING_DENIED" });
	});

	it("refuses a binding that names a different service", async () => {
		const world = pactWorld([STATES.accepting]);
		const discovery = await discovered(world);

		await expect(
			registerAnonymousAgent({
				port: world.port,
				discovery,
				binding: binding({ service: "https://other.example.test/" }),
				requestedScopes: scopes("repo:read"),
			}),
		).rejects.toMatchObject({ code: "AUTHMD_REGISTRATION_UNSUPPORTED" });
	});
});

describe("re-registration after revocation", () => {
	async function revokedFirst() {
		const world = pactWorld([STATES.accepting]);
		const discovery = await discovered(world);
		const first = await registerAnonymousAgent({
			port: world.port,
			discovery,
			binding: binding(),
			requestedScopes: scopes("repo:read"),
		});
		const revoked = await revokeAgentPrincipal({
			principal: first,
			credential: first.credential,
		});
		return { world, discovery, revoked };
	}

	it("registers under a brand new registration_id", async () => {
		const { world, discovery, revoked } = await revokedFirst();
		world.enter(STATES.replaced);

		const replacement = await reRegisterAfterRevocation({
			revoked,
			registration: {
				port: world.port,
				discovery,
				binding: binding(),
				requestedScopes: scopes("repo:read"),
			},
		});

		expect(world.unmatched).toEqual([]);
		expect(replacement.registrationRef).toBe("reg_02NEWREGISTRATION");
		expect(replacement.phase).toBe("pre-claim");
	});

	it("refuses a service that hands back the revoked registration_id", async () => {
		const { world, discovery, revoked } = await revokedFirst();

		await expect(
			reRegisterAfterRevocation({
				revoked,
				registration: {
					port: world.port,
					discovery,
					binding: binding(),
					requestedScopes: scopes("repo:read"),
				},
			}),
		).rejects.toMatchObject({ code: "AUTHMD_REVOKED" });
	});
});

function never(): never {
	throw new Error("registration carried no claim grant");
}
