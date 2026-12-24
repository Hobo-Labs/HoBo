import { readFileSync } from "node:fs";
import type { PolicyDecisionRequest } from "@hobo/contracts";
import type { JsonValue } from "@hobo/core/json";
import { repoPath } from "@hobo/repo-root";
import { describe, expect, it } from "vitest";
import { createCedarGatePlane } from "../../src/cedar.js";
import { createOpaGatePlane } from "../../src/opa.js";
import type { FetchLike } from "../../src/planes.js";

const pact: {
	interactions: {
		description: string;
		request: { body: PolicyDecisionRequest };
		response: {
			body: {
				effect: string;
				reason: string;
				evidence: { policyIds: string[] };
			};
		};
	}[];
} = JSON.parse(
	readFileSync(
		repoPath(
			import.meta.url,
			"packages/internal/core/contracts/contracts/pacts/gatekeeper-policy-engine.pact.json",
		),
		"utf8",
	),
);
const costQuota = { quota: "deployments/day", used: 2, limit: 20 };

function engine(answer: JsonValue) {
	const bodies: JsonValue[] = [];
	const fetchFn: FetchLike = async (_url, { body }) => {
		bodies.push(JSON.parse(body));
		return { status: 200, json: async () => answer };
	};
	return { bodies, fetchFn };
}

describe.each(pact.interactions)(
	"Gatekeeper policy Pact on external engines: $description",
	({ request: { body: request }, response: { body: recorded } }) => {
		const {
			effect,
			reason,
			evidence: { policyIds },
		} = recorded;
		const fact = {
			type: "policy.Decided",
			policyIds,
			subject: request.subject,
			action: request.action,
			resource: request.resource,
		};

		it("OPA carries the recorded effect, reason and policy ids", async () => {
			const reasons = [
				{ plane: "policy", code: "approval-required", message: reason },
			];
			const { bodies, fetchFn } = engine({
				result: { effect, reasons, policyIds },
			});
			const decision = await createOpaGatePlane({
				endpoint: "http://opa.test:8181",
				fetchFn,
			}).evaluate({ request, costQuota });

			expect(bodies).toEqual([{ input: { request, costQuota } }]);
			expect(decision).toEqual({
				effect,
				reasons,
				events: [{ ...fact, effect, engine: "opa/rego@v1" }],
			});
		});

		it("Cedar has no approval verdict, so its Deny holds the promotion", async () => {
			const { bodies, fetchFn } = engine({
				decision: "Deny",
				diagnostics: { reason: policyIds, errors: [] },
			});
			const decision = await createCedarGatePlane({
				endpoint: "http://cedar.test:8180",
				fetchFn,
			}).evaluate({ request, costQuota });

			expect(bodies).toEqual([
				{
					principal: 'Agent::"spiffe://tenant-a/yard/prod/agent/deployer"',
					action: 'Action::"hobo:delta:promote"',
					resource: 'Deployment::"deployment:checkout-prod"',
					context: { phase: "apply", target: "prod", costQuota },
				},
			]);
			expect(decision).toEqual({
				effect: "deny",
				reasons: [
					{
						plane: "policy",
						code: "policy-denied",
						message: "denied by Cedar policies prod-deploy-requires-approval",
					},
				],
				events: [{ ...fact, effect: "deny", engine: "cedar@v1" }],
			});
		});
	},
);
