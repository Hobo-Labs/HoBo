import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import { fleetSignInFactories } from "../../src/index.js";
import { nonceOf } from "../../src/signin/oidc.js";

const PACT_PATH = fileURLToPath(
	new URL("../../contracts/oidc-discovery.pact.json", import.meta.url),
);
const PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);
const ISSUER = "https://login.example";
const AUTHORIZATION_ENDPOINT = "https://login.example/authorize";
const begin = {
	state: "contract-state",
	codeChallenge: "c".repeat(43),
	redirectUri: "https://authority.example.test/callback",
};

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function oidcProvider(answer: (recorded: Response) => Promise<Response>) {
	const world = pactBackedTransport(PACT);
	worlds.push(world);
	const factory = fleetSignInFactories.get("oidc");
	if (!factory) throw new Error("Missing OIDC sign-in adapter");
	const redirects: (RequestRedirect | undefined)[] = [];
	const urls: string[] = [];
	const provider = factory({
		issuer: ISSUER,
		clientId: "fleet-client",
		now: () => 0,
		fetch: async (url, init) => {
			urls.push(String(url));
			redirects.push(init?.redirect);
			return answer(await world.fetchImpl(url, init));
		},
	});
	return { provider, world, redirects, urls };
}

describe("Fleet OIDC discovery Pact", () => {
	it("discovers the enrolled issuer's endpoints and binds state, nonce and PKCE", async () => {
		const { provider, world, redirects, urls } = oidcProvider(
			async (recorded) => recorded,
		);
		const authorization = new URL((await provider.begin(begin)).url);
		expect(authorization.origin + authorization.pathname).toBe(
			AUTHORIZATION_ENDPOINT,
		);
		expect(authorization.searchParams.get("state")).toBe(begin.state);
		expect(authorization.searchParams.get("code_challenge")).toBe(
			begin.codeChallenge,
		);
		expect(authorization.searchParams.get("code_challenge_method")).toBe(
			"S256",
		);
		expect(authorization.searchParams.get("nonce")).toBe(nonceOf(begin.state));
		expect(urls).toEqual([`${ISSUER}/.well-known/openid-configuration`]);
		expect(redirects).toEqual(["error"]);
		expect(world.calls.map((call) => call.path)).toEqual([
			"/.well-known/openid-configuration",
		]);
	});

	it("refuses a discovery document that names another issuer", async () => {
		const { provider } = oidcProvider(
			async (recorded) =>
				new Response(
					(await recorded.text()).replace(
						JSON.stringify(ISSUER),
						JSON.stringify("https://other-issuer.example.test"),
					),
					{ status: recorded.status, headers: recorded.headers },
				),
		);
		await expect(provider.begin(begin)).rejects.toThrow(
			/issuer's discovery document/,
		);
	});

	it("reports a discovery request that does not ask for JSON", async () => {
		const world = pactBackedTransport(PACT);
		await world.fetchImpl(`${ISSUER}/.well-known/openid-configuration`, {
			method: "GET",
			headers: { accept: "text/html" },
		});
		expect(world.fidelityViolations().map((v) => v.kind)).toEqual([
			"header-mismatch",
		]);
	});
});
