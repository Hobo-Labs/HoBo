import { beforeAll, describe, expect, it } from "vitest";
import pact from "../contracts/pacts/provider-cedar-boundary.pact.json" with {
	type: "json",
};
import { createCedarGatePlane, type PolicyEngineFetch } from "../src/index.js";

const endpoint = process.env.HOBO_CEDAR_AGENT_URL;
const request = {
	subject: { kind: "user", id: "u1" },
	action: "deploy",
	resource: { kind: "bindle", id: "b1" },
	phase: "plan",
	context: { target: "prod" },
};
const costQuota = { quota: "resources", used: 0, limit: 100 };
const policies = [
	{
		id: "policy0",
		content: `forbid(principal, action == Action::"deploy", resource) when { context.target == "prod" };`,
	},
	{
		id: "policy1",
		content: `permit(principal == User::"u1", action, resource == Bindle::"b1");`,
	},
];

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
			response: { status: response.status, body },
		});
		return { status: response.status, json: async () => body };
	};
	return {
		exchanges,
		plane: createCedarGatePlane({ endpoint: endpoint ?? "", fetchFn }),
	};
}

describe.skipIf(!endpoint)("Cedar boundary Pact on a live cedar-agent", () => {
	beforeAll(async () => {
		const stored = await fetch(`${endpoint}/v1/policies`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(policies),
		});
		expect(stored.status).toBe(200);
	});

	it.each(pact.interactions)("$description", async (recorded) => {
		const { exchanges, plane } = gatePlane();
		const decision = await plane.evaluate({ request, costQuota });
		const { method, path, body } = recorded.request;
		expect(exchanges).toEqual([
			{
				request: { method, path, body },
				response: {
					status: recorded.response.status,
					body: recorded.response.body,
				},
			},
		]);
		expect(decision).toMatchObject({
			effect: "deny",
			reasons: [{ message: "denied by Cedar policies policy0" }],
		});
	});

	it.each([
		["allows a request the freeze does not cover", { target: "dev" }, "allow"],
		["denies when the freeze cannot be evaluated", {}, "deny"],
	])("%s", async (_name, context, effect) => {
		const { exchanges, plane } = gatePlane();
		const decision = await plane.evaluate({
			request: { ...request, context },
			costQuota,
		});
		expect(exchanges).toMatchObject([
			{ response: { body: { decision: "Allow" } } },
		]);
		expect(decision).toMatchObject({
			effect,
			reasons: effect === "allow" ? [] : [{ code: "policy-evaluation-failed" }],
		});
	});
});
