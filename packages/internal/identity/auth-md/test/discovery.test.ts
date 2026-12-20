import { describe, expect, it } from "vitest";

import {
	AuthMdError,
	assertGrantTypeSupported,
	authorizationServerMetadataUrl,
	CLAIM_GRANT_TYPE,
	discoverAuthMd,
	JWT_BEARER_GRANT_TYPE,
	parseAuthorizationServerMetadata,
	parseHttpsUrl,
	parseProtectedResourceMetadata,
	protectedResourceMetadataUrl,
	requestBounded,
} from "../src/index.js";
import { authMdJsonObject } from "../src/json.js";
import {
	AGREEING_AUTH_MD,
	AUTH_MD_URL,
	ISSUER,
	METADATA_URL,
	OVERCLAIMING_AUTH_MD,
	pactWorld,
	RESOURCE,
	responseBody,
	STATES,
	transportFetch,
} from "./fixtures.js";

const ISSUER_URL = parseHttpsUrl(ISSUER);
const PRM = responseBody(
	"publishes protected resource metadata naming its authorization server",
);
const AS_METADATA = responseBody(
	"publishes authorization server metadata with its agent_auth block",
);

describe("discovery over the pact", () => {
	it("walks protected resource metadata to the authorization server's agent_auth block", async () => {
		const world = pactWorld([STATES.accepting]);
		const discovery = await discoverAuthMd({
			port: world.port,
			resource: RESOURCE,
		});

		expect(world.unmatched).toEqual([]);
		expect(discovery.authorizationServer.tokenEndpoint).toBe(
			`${ISSUER}/oauth2/token`,
		);
		expect(discovery.identityEndpoint).toBe(`${ISSUER}/agent/identity`);
		expect(discovery.anonymousRegistrationSupported).toBe(true);
		expect(discovery.effectiveScopes).toEqual(["repo:read", "issues:write"]);
		expect(() =>
			assertGrantTypeSupported(discovery.authorizationServer, CLAIM_GRANT_TYPE),
		).not.toThrow();
		expect(() =>
			assertGrantTypeSupported(
				discovery.authorizationServer,
				JWT_BEARER_GRANT_TYPE,
			),
		).not.toThrow();
	});

	it("reports no anonymous registration when agent_auth offers no anonymous identities", async () => {
		const world = pactWorld([STATES.noAnonymous]);
		const discovery = await discoverAuthMd({
			port: world.port,
			resource: RESOURCE,
		});
		expect(discovery.anonymousRegistrationSupported).toBe(false);
		expect(discovery.identityEndpoint).toBeUndefined();
		expect(world.unmatched).toEqual([]);
	});

	it("refuses a grant type the authorization server does not advertise", async () => {
		const world = pactWorld([STATES.accepting]);
		const discovery = await discoverAuthMd({
			port: world.port,
			resource: RESOURCE,
		});
		expect(() =>
			assertGrantTypeSupported(
				discovery.authorizationServer,
				"client_credentials",
			),
		).toThrowError(
			expect.objectContaining({ code: "AUTHMD_REGISTRATION_UNSUPPORTED" }),
		);
	});

	it("takes scopes and registration support from metadata, never from prose", async () => {
		const world = pactWorld([STATES.accepting], {
			documents: { [AUTH_MD_URL]: OVERCLAIMING_AUTH_MD },
		});
		const discovery = await discoverAuthMd({
			port: world.port,
			resource: RESOURCE,
		});

		expect(discovery.effectiveScopes).not.toContain("admin:all");
		expect(discovery.document?.declaredScopes).toContain("admin:all");
		expect(discovery.conflicts).toEqual([
			expect.objectContaining({
				field: "scopesSupported",
				authority: "metadata",
			}),
		]);
	});

	it("reports no conflict when prose agrees", async () => {
		const world = pactWorld([STATES.accepting], {
			documents: { [AUTH_MD_URL]: AGREEING_AUTH_MD },
		});
		const discovery = await discoverAuthMd({
			port: world.port,
			resource: RESOURCE,
		});

		expect(discovery.conflicts).toEqual([]);
	});

	it("survives a missing companion document, because metadata is sufficient", async () => {
		const world = pactWorld([STATES.accepting]);
		const discovery = await discoverAuthMd({
			port: world.port,
			resource: RESOURCE,
		});

		expect(discovery.document).toBeUndefined();
	});
});

describe("metadata parsing", () => {
	it("treats an authorization server without an identity endpoint as unable to register", () => {
		const { agent_auth: _agentAuth, ...withoutAgentAuth } = AS_METADATA;
		const server = parseAuthorizationServerMetadata(
			withoutAgentAuth,
			ISSUER_URL,
		);
		expect(server.agentAuth).toBeUndefined();
	});

	it("rejects protected resource metadata with no authorization server", () => {
		expect(() =>
			parseProtectedResourceMetadata({ ...PRM, authorization_servers: [] }),
		).toThrowError(
			expect.objectContaining({ code: "AUTHMD_METADATA_INVALID" }),
		);
	});

	it("rejects a non-https resource", () => {
		expect(() =>
			parseProtectedResourceMetadata({
				...PRM,
				resource: "http://api.example.test/",
			}),
		).toThrowError(
			expect.objectContaining({ code: "AUTHMD_METADATA_INVALID" }),
		);
	});

	it("rejects authorization server metadata whose issuer is not the one the resource named", () => {
		expect(() =>
			parseAuthorizationServerMetadata(
				{ ...AS_METADATA, issuer: "https://other.example.test" },
				ISSUER_URL,
			),
		).toThrowError(
			expect.objectContaining({ code: "AUTHMD_METADATA_INVALID" }),
		);
	});

	it("rejects an agent_auth endpoint on another origin", () => {
		const agentAuth = authMdJsonObject(AS_METADATA.agent_auth, "agent_auth");
		expect(() =>
			parseAuthorizationServerMetadata(
				{
					...AS_METADATA,
					agent_auth: {
						...agentAuth,
						identity_endpoint: "https://evil.example.test/agent/identity",
					},
				},
				ISSUER_URL,
			),
		).toThrowError(
			expect.objectContaining({ code: "AUTHMD_METADATA_INVALID" }),
		);
	});

	it("rejects a non-JSON metadata response", async () => {
		await expect(
			discoverAuthMd({
				port: transportFetch({ [METADATA_URL]: { text: "<html>nope</html>" } }),
				resource: RESOURCE,
			}),
		).rejects.toMatchObject({ code: "AUTHMD_METADATA_INVALID" });
	});

	it("derives the well-known URLs the spec names", () => {
		expect(protectedResourceMetadataUrl(`${RESOURCE}/v1/things`)).toBe(
			METADATA_URL,
		);
		expect(authorizationServerMetadataUrl(ISSUER)).toBe(
			`${ISSUER}/.well-known/oauth-authorization-server`,
		);
		expect(authorizationServerMetadataUrl(`${ISSUER}/tenant`)).toBe(
			`${ISSUER}/.well-known/oauth-authorization-server/tenant`,
		);
	});
});

describe("transport guards", () => {
	it("refuses plain HTTP", async () => {
		await expect(
			requestBounded(transportFetch({}), "http://api.example.test/x"),
		).rejects.toBeInstanceOf(AuthMdError);
	});

	it("refuses a redirect to another host", async () => {
		const port = transportFetch({
			[METADATA_URL]: {
				status: 302,
				headers: { location: "https://evil.example.test/.well-known/x" },
			},
		});
		await expect(requestBounded(port, METADATA_URL)).rejects.toMatchObject({
			code: "AUTHMD_DISCOVERY_FAILED",
		});
	});

	it("follows a same-host redirect", async () => {
		const port = transportFetch({
			[METADATA_URL]: {
				status: 307,
				headers: { location: `${RESOURCE}/metadata.json` },
			},
			[`${RESOURCE}/metadata.json`]: { text: JSON.stringify(PRM) },
		});
		const response = await requestBounded(port, METADATA_URL);
		expect(response.url).toBe(`${RESOURCE}/metadata.json`);
	});

	it("enforces the response size bound", async () => {
		const port = transportFetch(
			{ [AUTH_MD_URL]: { text: "x".repeat(4096) } },
			512,
		);
		await expect(requestBounded(port, AUTH_MD_URL)).rejects.toMatchObject({
			code: "AUTHMD_DISCOVERY_FAILED",
		});
	});

	it("surfaces a transport failure as AUTHMD_DISCOVERY_FAILED", async () => {
		const fetchImpl: typeof fetch = async () => {
			throw new Error("connection reset");
		};
		await expect(
			requestBounded({ fetchImpl }, METADATA_URL),
		).rejects.toMatchObject({ code: "AUTHMD_DISCOVERY_FAILED" });
	});
});
