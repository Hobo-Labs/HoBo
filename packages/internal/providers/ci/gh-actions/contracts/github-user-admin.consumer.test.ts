import { expect, it } from "vitest";
import { createGithubInstallationAdminVerifier } from "../src/app-registration-http.js";
import {
	loadPackagePact,
	pactWorlds,
	requestLine,
} from "../test/support/pact-world.js";

const pact = loadPackagePact("github-user-admin.pact.json");

function verifierFor(fetchImpl: typeof fetch, token: string) {
	return createGithubInstallationAdminVerifier({
		github: {
			async appRequest(path) {
				expect(path).toBe("/app/installations/88");
				return Response.json({
					account: { id: 12, login: "test-org", type: "Organization" },
				});
			},
			async request() {
				throw new Error("unmatched App request");
			},
		},
		async getUserToken() {
			return token;
		},
		fetch: fetchImpl,
	});
}

const actor = { accountId: "account", subject: "github-user" };

it("verifies an installation owner through the declared GitHub user API interactions", async () => {
	expect(pact.interactions).toHaveLength(5);
	const worlds = pactWorlds();
	const world = worlds.open(pact);
	expect(await verifierFor(world.fetchImpl, "test-user-token")(actor, 88)).toBe(
		true,
	);
	expect(await verifierFor(world.fetchImpl, "member-token")(actor, 88)).toBe(
		false,
	);
	expect(world.calls.map(requestLine)).toEqual([
		"GET /user",
		"GET /user/memberships/orgs/test-org",
		"GET /user",
		"GET /user/memberships/orgs/test-org",
	]);
	worlds.assertHonoured();
});

it("reports a user token the pact does not record", async () => {
	const world = pactWorlds().open(pact);
	await verifierFor(world.fetchImpl, "unrecorded-token")(actor, 88);
	expect(world.fidelityViolations().map((violation) => violation.kind)).toEqual(
		["header-mismatch", "header-mismatch"],
	);
});
