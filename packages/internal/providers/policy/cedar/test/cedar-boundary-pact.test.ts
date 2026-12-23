import {
	type EntityUidJson,
	isAuthorized,
	policyToJson,
} from "@cedar-policy/cedar-wasm/nodejs";
import { describe, expect, it } from "vitest";
import pact from "../contracts/pacts/provider-cedar-boundary.pact.json" with {
	type: "json",
};
import {
	CEDAR_ENGINE_ID,
	createCedarGatePlane,
	type PolicyEngineFetch,
} from "../src/index.js";

type AuthorizationBody = (typeof pact.interactions)[number]["request"]["body"];

const ENDPOINT = "http://cedar.test:8180";
const PROD_FREEZE = `
forbid(principal, action == Action::"deploy", resource)
when { context.phase == "plan" && context.target == "prod" && context.costQuota.used < context.costQuota.limit };
permit(principal == User::"u1", action, resource == Bindle::"b1");
`;
const request = {
	subject: { kind: "user", id: "u1" },
	action: "deploy",
	resource: { kind: "bindle", id: "b1" },
	phase: "plan",
	context: { target: "prod" },
};
const costQuota = { quota: "resources", used: 0, limit: 100 };

function entity(literal: string): EntityUidJson {
	const parsed = policyToJson(
		`permit(principal == ${literal}, action, resource);`,
	);
	if (parsed.type !== "success") throw new Error(JSON.stringify(parsed.errors));
	const { principal } = parsed.json;
	if (principal.op !== "==" || !("entity" in principal))
		throw new Error(`Cedar did not read ${literal} as one entity`);
	return principal.entity;
}

function authorize(body: AuthorizationBody) {
	const answer = isAuthorized({
		principal: entity(body.principal),
		action: entity(body.action),
		resource: entity(body.resource),
		context: body.context,
		policies: { staticPolicies: PROD_FREEZE },
		entities: [],
	});
	if (answer.type !== "success") throw new Error(JSON.stringify(answer.errors));
	const { decision, diagnostics } = answer.response;
	return {
		decision: decision === "allow" ? "Allow" : "Deny",
		diagnostics: {
			reason: diagnostics.reason,
			errors: diagnostics.errors.map(({ error }) => error.message),
		},
	};
}

function cedarEngine() {
	const exchanges: object[] = [];
	const fetchFn: PolicyEngineFetch = async (url, { method, headers, body }) => {
		const sent = JSON.parse(body);
		const verdict = authorize(sent);
		exchanges.push({
			request: {
				method,
				path: url.slice(ENDPOINT.length),
				headers,
				body: sent,
			},
			body: verdict,
		});
		return { status: 200, json: async () => verdict };
	};
	return {
		exchanges,
		plane: createCedarGatePlane({ endpoint: ENDPOINT, fetchFn }),
	};
}

describe("Cedar authorization Pact", () => {
	it.each(pact.interactions)("$description", async (recorded) => {
		const { exchanges, plane } = cedarEngine();
		const decision = await plane.evaluate({ request, costQuota });

		expect(exchanges).toEqual([
			{ request: recorded.request, body: recorded.response.body },
		]);
		const policyIds = recorded.response.body.diagnostics.reason;
		expect(decision).toEqual({
			effect: "deny",
			reasons: [
				{
					plane: "policy",
					code: "policy-denied",
					message: `denied by Cedar policies ${policyIds.join(", ")}`,
				},
			],
			events: [
				{
					type: "policy.Decided",
					effect: "deny",
					engine: CEDAR_ENGINE_ID,
					policyIds,
					subject: request.subject,
					action: request.action,
					resource: request.resource,
				},
			],
		});
	});

	it("allows the same deploy once its target leaves the freeze", async () => {
		const { plane } = cedarEngine();
		const decision = await plane.evaluate({
			request: { ...request, context: { target: "staging" } },
			costQuota,
		});
		expect(decision).toMatchObject({
			effect: "allow",
			reasons: [],
			events: [{ policyIds: ["policy1"] }],
		});
	});
});
