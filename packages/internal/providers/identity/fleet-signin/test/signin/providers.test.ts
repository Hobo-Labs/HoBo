import { generateKeyPairSync, sign } from "node:crypto";
import type { JsonObject } from "@hobo/core";
import { cloneAsJson, isJsonString } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import { createAtprotoSignInProvider } from "../../src/signin/atproto.js";
import { createGithubSignInProvider } from "../../src/signin/github.js";
import { createOidcSignInProvider, nonceOf } from "../../src/signin/oidc.js";
import {
	PROVIDER_STATES,
	pactWorld,
	trackPactWorlds,
} from "../support/pact-worlds.js";

const NOW = Date.parse("2026-11-13T10:00:00Z");
const REDIRECT = "https://authority.example/v1/fleet/signin/callback";
const begin = {
	state: "state-1",
	redirectUri: REDIRECT,
	codeChallenge: "c".repeat(43),
};
const complete = {
	code: "code-1",
	state: "state-1",
	redirectUri: REDIRECT,
	codeVerifier: "v".repeat(43),
};

const replayed = trackPactWorlds();
const proofClaims = (proof: string | undefined) =>
	JSON.parse(Buffer.from(proof?.split(".")[1] ?? "", "base64url").toString());
const dpopNonceOf = (init: RequestInit | undefined) => {
	const proof = new Headers(init?.headers).get("dpop");
	return proof === null ? undefined : proofClaims(proof).nonce;
};

describe("the oidc provider", () => {
	const issuer = "https://login.example";
	const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const idToken = (claims: JsonObject) => {
		const head = Buffer.from(
			JSON.stringify({ alg: "RS256", kid: "k1" }),
		).toString("base64url");
		const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
		return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key.privateKey).toString("base64url")}`;
	};
	const signingIn = (claims: JsonObject) =>
		replayed("oidc-sign-in.pact.json", {
			states: [PROVIDER_STATES.signingKeys, PROVIDER_STATES.signedIdToken],
			params: {
				keys: [
					cloneAsJson({
						...key.publicKey.export({ format: "jwk" }),
						kid: "k1",
					}),
				],
				id_token: idToken(claims),
			},
		});
	const good = {
		iss: issuer,
		aud: "fleet-client",
		sub: "alice-123",
		email: "alice@example.com",
		nonce: nonceOf("state-1"),
		exp: NOW / 1000 + 300,
		iat: NOW / 1000,
	};

	it("starts with PKCE and a nonce, and completes with a verified ID token", async () => {
		const world = signingIn(good);
		const provider = createOidcSignInProvider({
			issuer,
			clientId: "fleet-client",
			clientSecret: async () => "s3cret",
			principalClaim: "email",
			fetch: world.fetchImpl,
			now: () => NOW,
		});
		const { url } = await provider.begin(begin);
		const query = new URL(url).searchParams;
		expect(query.get("code_challenge_method")).toBe("S256");
		expect(query.get("nonce")).toBe(nonceOf("state-1"));
		expect(query.get("scope")).toBe("openid email profile");
		const done = await provider.complete(complete);
		expect(done).toMatchObject({
			ok: true,
			value: {
				principal: { kind: "user", id: "login.example/alice@example.com" },
			},
		});
		const token = world.calls.find((call) => call.path === "/token");
		expect(
			new URLSearchParams(isJsonString(token?.body) ? token.body : "").get(
				"code_verifier",
			),
		).toBe("v".repeat(43));
	});

	it("refuses an ID token for another sign-in or another client", async () => {
		for (const claims of [
			{ ...good, nonce: "other" },
			{ ...good, aud: "someone-else" },
		]) {
			const provider = createOidcSignInProvider({
				issuer,
				clientId: "fleet-client",
				fetch: signingIn(claims).fetchImpl,
				now: () => NOW,
			});
			expect((await provider.complete(complete)).ok).toBe(false);
		}
	});
});

describe("the github provider", () => {
	it("maps the user and their organisations, using the token once", async () => {
		const world = replayed("github-oauth.pact.json", {
			states: [PROVIDER_STATES.validCode],
		});
		const provider = createGithubSignInProvider({
			clientId: "Iv1",
			clientSecret: async () => "s",
			fetch: world.fetchImpl,
		});
		const { url } = await provider.begin(begin);
		expect(new URL(url).searchParams.get("code_challenge")).toBe(
			"c".repeat(43),
		);
		expect(await provider.complete(complete)).toEqual({
			ok: true,
			value: {
				principal: { kind: "user", id: "github.com/octo" },
				claims: {
					iss: "https://github.com",
					login: "octo",
					id: "7",
					org: "acme,hobo",
				},
			},
		});
		expect(
			world.calls.filter(
				(call) => call.headers?.authorization === "Bearer gho_x",
			),
		).toHaveLength(2);
	});

	it("refuses when GitHub refuses the code", async () => {
		const provider = createGithubSignInProvider({
			clientId: "Iv1",
			clientSecret: async () => "s",
			fetch: replayed("github-oauth.pact.json", {
				states: [PROVIDER_STATES.refusedCode],
			}).fetchImpl,
		});
		expect((await provider.complete(complete)).ok).toBe(false);
	});
});

describe("the sign-in pacts", () => {
	it("report a token request with a code they do not record", async () => {
		const world = pactWorld("github-oauth.pact.json", {
			states: [PROVIDER_STATES.validCode],
		});
		const provider = createGithubSignInProvider({
			clientId: "Iv1",
			clientSecret: async () => "s",
			fetch: world.fetchImpl,
		});
		await provider.complete({ ...complete, code: "code-2" });
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toContain("body-mismatch");
	});
});

describe("the atproto provider", () => {
	const server = "https://pds.example";
	it("pushes the request, retries the token request with the server's DPoP nonce, and names the DID", async () => {
		const unnonced = replayed("atproto-oauth.pact.json", {
			states: [PROVIDER_STATES.noDpopNonce],
		});
		const nonced = replayed("atproto-oauth.pact.json", {
			states: [PROVIDER_STATES.dpopNonceIssued],
		});
		const servingProof: typeof fetch = (input, init) =>
			(dpopNonceOf(init) === "n-1" ? nonced : unnonced).fetchImpl(input, init);
		const provider = createAtprotoSignInProvider({
			authorizationServer: server,
			clientId: "https://authority.example/client-metadata.json",
			fetch: servingProof,
			now: () => NOW,
		});
		const { url } = await provider.begin(begin);
		expect(new URL(url).searchParams.get("request_uri")).toBe(
			"urn:ietf:params:oauth:request_uri:abc",
		);
		const done = await provider.complete(complete);
		expect(done).toMatchObject({
			ok: true,
			value: { principal: { kind: "user", id: "did:plc:alice" } },
		});
		expect(unnonced.calls.map((call) => call.path)).toEqual([
			"/.well-known/oauth-authorization-server",
			"/par",
			"/token",
		]);
		const retried = nonced.calls.at(-1);
		expect(retried?.path).toBe("/token");
		expect(proofClaims(retried?.headers?.dpop)).toMatchObject({
			nonce: "n-1",
			htm: "POST",
			htu: `${server}/token`,
		});
	});
});
