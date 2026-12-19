import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseRoutingPlan } from "@hobo/core";
import { loadPactDirectory } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { describe, expect, it } from "vitest";

import { createVercelTrafficRouting } from "../../src/index.js";
import { requirePact } from "../helpers/pact-fetch.js";

const contractsDir = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

async function vercelPact() {
	return requirePact(
		await loadPactDirectory(path.join(contractsDir, "pacts")),
		"VercelTrafficRoutingApi",
	);
}

function sent(world: PactWorld): string[] {
	return world.calls.map(({ method, path }) => `${method} ${path}`);
}

function expectContract(world: PactWorld) {
	expect(world.countUnmatched()).toBe(0);
	expect(world.fidelityViolations()).toEqual([]);
}

describe("VercelTrafficRoutingApi consumer contract", () => {
	it("applies rolling release, observes, and revokes through the Pact mock", async () => {
		const world = pactBackedTransport(await vercelPact());

		const plan = parseRoutingPlan({
			planId: "plan:checkout:rr",
			intent: {
				service: "checkout",
				tenantId: "tenant-a",
				rules: [
					{
						backends: [
							{
								id: "backend:stable",
								service: "checkout",
								weight: 75,
								endpoint: "https://stable.example.test",
							},
							{
								id: "backend:canary",
								service: "checkout",
								weight: 25,
								endpoint: "https://canary.example.test",
							},
						],
						weightStrategy: "static",
					},
				],
			},
			backends: [
				{
					id: "backend:stable",
					service: "checkout",
					weight: 75,
					endpoint: "https://stable.example.test",
				},
				{
					id: "backend:canary",
					service: "checkout",
					weight: 25,
					endpoint: "https://canary.example.test",
				},
			],
			createdAt: "2026-08-03T15:00:00.000Z",
		});
		const routing = createVercelTrafficRouting({
			token: "test-token",
			projectIdOrName: "prj_checkout",
			deploymentIdsByBackend: {
				"backend:stable": "dpl_stable",
				"backend:canary": "dpl_canary",
			},
			mode: "rolling-release",
			fetchImpl: world.fetchImpl,
		});

		await expect(routing.apply(plan)).resolves.toMatchObject({
			provider: "vercel",
			realized: "full",
			appliedRules: 1,
		});
		await expect(routing.status(plan.planId)).resolves.toMatchObject({
			active: true,
			realized: "partial",
		});
		await expect(routing.revoke(plan.planId)).resolves.toEqual({
			ok: true,
			notes: [],
		});
		expect(sent(world)).toEqual([
			"PATCH /v1/projects/prj_checkout/rolling-release/config",
			"POST /v1/projects/prj_checkout/rolling-release/start",
			"GET /v1/projects/prj_checkout/rolling-release",
			"DELETE /v1/projects/prj_checkout/rolling-release/config",
		]);
		expectContract(world);
	});

	it("applies path rewrites, observes, and revokes through the Pact mock", async () => {
		const world = pactBackedTransport(await vercelPact());

		const plan = parseRoutingPlan({
			planId: "plan:checkout:rewrites",
			intent: {
				service: "checkout",
				tenantId: "tenant-a",
				rules: [
					{
						match: { pathPrefix: "/api" },
						backends: [
							{
								id: "backend:api",
								service: "checkout-api",
								weight: 100,
								endpoint: "https://api.example.test",
							},
						],
						weightStrategy: "static",
					},
				],
			},
			backends: [
				{
					id: "backend:api",
					service: "checkout-api",
					weight: 100,
					endpoint: "https://api.example.test",
				},
			],
			createdAt: "2026-08-03T15:00:00.000Z",
		});
		const routing = createVercelTrafficRouting({
			token: "test-token",
			projectIdOrName: "prj_checkout",
			mode: "rewrites",
			fetchImpl: world.fetchImpl,
		});

		await expect(routing.apply(plan)).resolves.toMatchObject({
			provider: "vercel",
			realized: "full",
			appliedRules: 1,
			capabilities: expect.arrayContaining([
				"path-prefix",
				"weighted-backends",
			]),
		});
		await expect(routing.status(plan.planId)).resolves.toMatchObject({
			active: true,
			realized: "full",
		});
		await expect(routing.revoke(plan.planId)).resolves.toEqual({
			ok: true,
			notes: [],
		});
		expect(sent(world)).toEqual([
			"PUT /v1/projects/prj_checkout/routes",
			"POST /v1/projects/prj_checkout/routes/versions",
			"GET /v1/projects/prj_checkout/routes",
			"PUT /v1/projects/prj_checkout/routes",
			"POST /v1/projects/prj_checkout/routes/versions",
		]);
		expectContract(world);
	});
});
