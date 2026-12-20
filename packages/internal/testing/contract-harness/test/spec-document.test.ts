import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parsePactDocument } from "../src/pact.js";
import {
	pinnedSpecVocabulary,
	SpecDocumentPinError,
	specDocumentPactFailures,
	specVocabulary,
} from "../src/spec-document.js";

const SPEC = [
	"# Service",
	"",
	"Fetch `GET <authorization_servers[0]>/.well-known/oauth-authorization-server`.",
	"",
	"```json",
	'{ "token_endpoint": "https://auth.example.test/oauth2/token",',
	'  "revocation_endpoint": "https://auth.example.test/oauth2/revoke" }',
	"```",
	"",
	"```http",
	"POST /agent/identity",
	"Content-Type: application/json",
	"",
	'{ "type": "anonymous" }',
	"```",
	"",
	"```json",
	'{ "registration_id": "reg_...", "claim": { "user_code": "123456" } }',
	"```",
	"",
	"```http",
	"POST /oauth2/token",
	"Content-Type: application/x-www-form-urlencoded",
	"",
	"grant_type=urn:example:claim",
	"&claim_token=<clm_...>",
	"```",
	"",
	"Revoke with `token=<access_token>&token_type_hint=access_token`.",
].join("\n");

const pactOf = (interactions: readonly object[]) =>
	parsePactDocument({
		consumer: { name: "TestConsumer" },
		provider: { name: "TestProvider" },
		interactions,
		metadata: { pactSpecification: { version: "3.0.0" } },
	});

const documented = pactOf([
	{
		description: "registers",
		request: {
			method: "POST",
			path: "/agent/identity",
			body: { type: "anonymous" },
		},
		response: {
			status: 200,
			body: { registration_id: "reg_1", claim: { user_code: "000000" } },
		},
	},
	{
		description: "polls",
		request: {
			method: "POST",
			path: "/oauth2/token",
			body: "grant_type=urn%3Aexample%3Aclaim&claim_token=clm_1",
		},
		response: { status: 400, body: '{"token_endpoint":"x"}' },
	},
	{
		description: "revokes",
		request: {
			method: "POST",
			path: "/oauth2/revoke",
			body: "token=t&token_type_hint=access_token",
		},
		response: { status: 200 },
	},
	{
		description: "reads metadata",
		request: { method: "GET", path: "/.well-known/oauth-authorization-server" },
		response: { status: 200, body: { revocation_endpoint: "x" } },
	},
]);

describe("specVocabulary", () => {
	it("reads routes and fields from request lines, examples and inline code", () => {
		const vocabulary = specVocabulary(SPEC);
		expect([...vocabulary.routes].sort()).toEqual([
			"/.well-known/oauth-authorization-server",
			"/agent/identity",
			"/oauth2/revoke",
			"/oauth2/token",
		]);
		expect([...vocabulary.fields].sort()).toEqual([
			"claim",
			"claim_token",
			"grant_type",
			"registration_id",
			"revocation_endpoint",
			"token",
			"token_endpoint",
			"token_type_hint",
			"type",
			"user_code",
		]);
	});
});

describe("specDocumentPactFailures", () => {
	const vocabulary = specVocabulary(SPEC);

	it("accepts a pact whose every route and field the spec names", () => {
		expect(specDocumentPactFailures(documented, vocabulary)).toEqual([]);
	});

	it("reports a route, request, query and nested response field the spec never names", () => {
		const invented = pactOf([
			{
				description: "invented registration",
				request: {
					method: "POST",
					path: "/agent/register?poll=1",
					body: { requested_scopes: ["a"] },
				},
				response: {
					status: 200,
					body: { registration_id: "r", claim: { poll_token: "p" } },
				},
			},
			{
				description: "invented form field",
				request: {
					method: "POST",
					path: "/oauth2/token",
					body: "grant_type=x&client_assertion=y",
				},
				response: { status: 200 },
			},
		]);
		expect(specDocumentPactFailures(invented, vocabulary)).toEqual([
			{
				description: "invented registration",
				reason: "POST /agent/register is not a route the spec names",
			},
			{
				description: "invented registration",
				reason: "query field poll is not named by the spec",
			},
			{
				description: "invented registration",
				reason: "request field requested_scopes is not named by the spec",
			},
			{
				description: "invented registration",
				reason: "200 response field poll_token is not named by the spec",
			},
			{
				description: "invented form field",
				reason: "request field client_assertion is not named by the spec",
			},
		]);
	});
});

describe("pinnedSpecVocabulary", () => {
	const pin = {
		url: "https://example.test/spec.md",
		commit: "0000000000000000000000000000000000000000",
		retrievedAt: "2026-12-19",
		sha256: createHash("sha256").update(SPEC, "utf8").digest("hex"),
	};

	it("reads the pinned document", () => {
		expect(pinnedSpecVocabulary(SPEC, pin).routes.has("/agent/identity")).toBe(
			true,
		);
	});

	it("refuses a copy that differs from the pin", () => {
		expect(() => pinnedSpecVocabulary(`${SPEC}\n`, pin)).toThrow(
			SpecDocumentPinError,
		);
	});
});
