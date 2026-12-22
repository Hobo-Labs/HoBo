import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	loadPactDirectory,
	openApiPactFailures,
	type PactDocument,
} from "@hobo/testing-contract-harness";
import { beforeAll, describe, expect, it } from "vitest";

const contracts = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../contracts",
);

const PLAN_ROUTE_FROM_LICENSE_ROUTER =
	"GET /api/v1/organizations/00000000-0000-4000-8000-0000000000a1/plan is not a documented operation";

let pacts: readonly PactDocument[];
let document: Parameters<typeof openApiPactFailures>[1];

beforeAll(async () => {
	pacts = await loadPactDirectory(path.join(contracts, "pacts"));
	document = JSON.parse(
		await readFile(
			path.join(contracts, "openapi/infisical.openapi.json"),
			"utf8",
		),
	);
});

describe("Infisical pacts against Infisical's pinned OpenAPI document", () => {
	it("checks every Infisical pact", () => {
		expect(pacts.map((pact) => pact.provider.name).sort()).toEqual([
			"InfisicalAdminApi",
			"InfisicalAgentVaultApi",
			"InfisicalApi",
			"InfisicalOrganizationApi",
		]);
	});

	it.each(["InfisicalAdminApi", "InfisicalAgentVaultApi", "InfisicalApi"])(
		"records only documented requests and responses for %s",
		(provider) => {
			const pact = pacts.find(
				(candidate) => candidate.provider.name === provider,
			);
			expect(pact).toBeDefined();
			expect(pact && openApiPactFailures(pact, document)).toEqual([]);
		},
	);

	it("departs from the document only for the plan route its license router serves", () => {
		const pact = pacts.find(
			(candidate) => candidate.provider.name === "InfisicalOrganizationApi",
		);
		expect(pact && openApiPactFailures(pact, document)).toEqual([
			{
				description: "read the organization plan with its rate limits",
				reason: PLAN_ROUTE_FROM_LICENSE_ROUTER,
			},
			{
				description:
					"read the organization plan when Infisical answers a plan without a slug",
				reason: PLAN_ROUTE_FROM_LICENSE_ROUTER,
			},
		]);
	});

	it("reports the route the client used to read memberships from", () => {
		const pact = pacts.find(
			(candidate) => candidate.provider.name === "InfisicalApi",
		);
		const membership = pact?.interactions.find((interaction) =>
			interaction.request.path.includes("/memberships/identities"),
		);
		expect(membership).toBeDefined();
		if (pact === undefined || membership === undefined) return;
		const regressed = {
			...pact,
			interactions: [
				{
					...membership,
					request: {
						...membership.request,
						path: membership.request.path.replace(
							"/memberships/identities",
							"/identities",
						),
					},
				},
			],
		};
		expect(
			openApiPactFailures(regressed, document).map((failure) => failure.reason),
		).toEqual([
			"GET /api/v1/projects/proj-1/identities is not a documented operation",
		]);
	});
});
