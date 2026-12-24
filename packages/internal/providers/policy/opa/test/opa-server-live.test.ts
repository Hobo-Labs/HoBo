import { beforeAll, describe, expect, it } from "vitest";
import pact from "../contracts/pacts/provider-opa-boundary.pact.json" with {
	type: "json",
};
import { createOpaGatePlane, type PolicyEngineFetch } from "../src/index.js";

const endpoint = process.env.HOBO_OPA_URL;
const freeze = `package hobo.broker
import rego.v1
decision := {
	"effect": "deny",
	"reasons": [{"plane": "policy", "code": "prod-freeze", "message": "prod deploys are frozen"}],
	"policyIds": ["hobo.policy.freeze/v1"],
} if {
	input.request.context.target == "prod"
	input.costQuota.used < input.costQuota.limit
}
decision := {"effect": "allow", "reasons": [], "policyIds": ["hobo.policy.dev/v1"]} if {
	input.request.context.target == "dev"
}
`;

function gatePlane() {
	const exchanges: object[] = [];
	const fetchFn: PolicyEngineFetch = async (url, init) => {
		const response = await fetch(url, init);
		const body = await response.json();
		exchanges.push({
			request: {
				method: init.method,
				path: new URL(url).pathname,
				body: JSON.parse(init.body),
			},
			response: {
				status: response.status,
				headers: { "content-type": response.headers.get("content-type") },
				body,
			},
		});
		return { status: response.status, json: async () => body };
	};
	return {
		exchanges,
		plane: createOpaGatePlane({ endpoint: endpoint ?? "", fetchFn }),
	};
}

describe.skipIf(!endpoint)("OPA boundary Pact on a live OPA server", () => {
	beforeAll(async () => {
		const stored = await fetch(`${endpoint}/v1/policies/hobo`, {
			method: "PUT",
			headers: { "content-type": "text/plain" },
			body: freeze,
		});
		expect(stored.status).toBe(200);
	});

	it.each(pact.interactions)("$description", async ({ request, response }) => {
		const { exchanges, plane } = gatePlane();
		const decision = await plane.evaluate(request.body.input);
		const { method, path, body } = request;
		expect(exchanges).toEqual([{ request: { method, path, body }, response }]);
		expect(decision).toMatchObject({
			effect: response.body.result.effect,
			reasons: response.body.result.reasons,
		});
	});

	it.each([
		["dev", "allow", []],
		["staging", "deny", [{ code: "policy-engine-unavailable" }]],
	])("answers a %s target with %s", async (target, effect, reasons) => {
		const recorded = pact.interactions[0]?.request.body.input;
		if (!recorded) throw new Error("The Pact has no interaction");
		const { plane } = gatePlane();
		expect(
			await plane.evaluate({
				...recorded,
				request: { ...recorded.request, context: { target } },
			}),
		).toMatchObject({ effect, reasons });
	});
});
