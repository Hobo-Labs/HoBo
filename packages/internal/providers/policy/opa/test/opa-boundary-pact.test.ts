import { describe, expect, it } from "vitest";
import pact from "../contracts/pacts/provider-opa-boundary.pact.json" with {
	type: "json",
};
import { createOpaGatePlane, OPA_ENGINE_ID } from "../src/index.js";

const ENDPOINT = "http://opa.test:8181";

describe("OPA Data API Pact", () => {
	it.each(pact.interactions)("$description", async ({ request, response }) => {
		const { request: decisionRequest, costQuota } = request.body.input;
		const sent: object[] = [];
		const plane = createOpaGatePlane({
			endpoint: ENDPOINT,
			fetchFn: async (url, { method, headers, body }) => {
				sent.push({
					method,
					path: url.slice(ENDPOINT.length),
					headers,
					body: JSON.parse(body),
				});
				return { status: response.status, json: async () => response.body };
			},
		});

		const decision = await plane.evaluate({
			request: decisionRequest,
			costQuota,
		});

		expect(sent).toEqual([request]);
		const { effect, reasons, policyIds } = response.body.result;
		expect(decision).toEqual({
			effect,
			reasons,
			events: [
				{
					type: "policy.Decided",
					effect,
					engine: OPA_ENGINE_ID,
					policyIds,
					subject: decisionRequest.subject,
					action: decisionRequest.action,
					resource: decisionRequest.resource,
				},
			],
		});
	});
});
