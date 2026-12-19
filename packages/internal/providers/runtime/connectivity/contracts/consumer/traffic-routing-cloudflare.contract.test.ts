import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseRoutingPlan } from "@hobo/core";
import {
	createMockProviderFromPact,
	loadPactDirectory,
	type PactRequest,
} from "@hobo/testing-contract-harness";
import { describe, expect, it } from "vitest";

import { createCloudflareTrafficRouting } from "../../src/index.js";
import {
	bodyRuleViolations,
	loadPactBodyRules,
} from "../helpers/pact-body-rules.js";
import { createFetchFromProvider } from "../helpers/pact-fetch.js";

const contractsDir = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

const bodyRules = loadPactBodyRules(
	path.join(contractsDir, "pacts", "traffic-routing-cloudflare.pact.json"),
);

describe("CloudflareLoadBalancingApi consumer contract", () => {
	it("applies, observes, and revokes routing through the Pact mock", async () => {
		const pacts = await loadPactDirectory(path.join(contractsDir, "pacts"));
		const pact = pacts.find(
			({ provider }) => provider.name === "CloudflareLoadBalancingApi",
		);
		expect(pact).toBeDefined();
		if (!pact) throw new Error("Cloudflare TrafficRouting Pact is missing");

		const plan = parseRoutingPlan({
			planId: "plan:checkout:pact",
			intent: {
				service: "checkout.example.test",
				tenantId: "tenant-a",
				rules: [
					{
						backends: [
							{
								id: "backend:primary",
								service: "checkout",
								weight: 100,
								endpoint: "https://checkout.example.test",
							},
						],
						weightStrategy: "static",
					},
				],
			},
			backends: [
				{
					id: "backend:primary",
					service: "checkout",
					weight: 100,
					endpoint: "https://checkout.example.test",
				},
			],
			createdAt: "2026-08-03T15:00:00.000Z",
		});
		const mock = createMockProviderFromPact(pact);
		const received: PactRequest[] = [];
		const routing = createCloudflareTrafficRouting({
			apiToken: "test-token",
			zoneId: "zone-a",
			loadBalancerIdsByPlan: {
				"plan:checkout:pact": "load-balancer-a",
			},
			poolIdsByBackend: { "backend:primary": "pool-primary" },
			fetchImpl: createFetchFromProvider({
				name: mock.name,
				handle: (request) => {
					received.push(request);
					return mock.handle(request);
				},
			}),
		});

		await expect(routing.apply(plan)).resolves.toMatchObject({
			provider: "cloudflare",
			realized: "full",
			appliedRules: 1,
		});
		await expect(routing.status(plan.planId)).resolves.toMatchObject({
			active: true,
			realized: "full",
		});
		await expect(routing.revoke(plan.planId)).resolves.toEqual({
			ok: true,
			notes: [],
		});
		expect(received.map((request) => request.headers?.authorization)).toEqual(
			received.map(() => "Bearer test-token"),
		);
	});

	it("creates pool and load balancer through the Pact mock when unmapped", async () => {
		const pacts = await loadPactDirectory(path.join(contractsDir, "pacts"));
		const pact = pacts.find(
			({ provider }) => provider.name === "CloudflareLoadBalancingApi",
		);
		expect(pact).toBeDefined();
		if (!pact) throw new Error("Cloudflare TrafficRouting Pact is missing");

		const plan = parseRoutingPlan({
			planId: "plan:checkout:create",
			intent: {
				service: "checkout.example.test",
				tenantId: "tenant-a",
				rules: [
					{
						backends: [
							{
								id: "backend:primary",
								service: "checkout",
								weight: 100,
								endpoint: "https://checkout.example.test",
							},
						],
						weightStrategy: "static",
					},
				],
			},
			backends: [
				{
					id: "backend:primary",
					service: "checkout",
					weight: 100,
					endpoint: "https://checkout.example.test",
				},
			],
			createdAt: "2026-08-03T15:00:00.000Z",
		});
		const mock = createMockProviderFromPact(pact);
		const received: PactRequest[] = [];
		const routing = createCloudflareTrafficRouting({
			apiToken: "test-token",
			zoneId: "zone-a",
			accountId: "account-a",
			fetchImpl: createFetchFromProvider({
				name: mock.name,
				handle: (request) => {
					received.push(request);
					return mock.handle(request);
				},
			}),
		});

		await expect(routing.apply(plan)).resolves.toMatchObject({
			provider: "cloudflare",
			realized: "full",
			appliedRules: 1,
		});
		const health = await routing.observeHealth(plan.planId);
		expect(health).toEqual([
			expect.objectContaining({
				backendId: "backend:primary",
				healthy: true,
				poolId: "pool-created-primary",
			}),
		]);
		await expect(routing.revoke(plan.planId)).resolves.toEqual({
			ok: true,
			notes: [],
		});

		const sentWithRules = received.flatMap((request) =>
			bodyRules
				.filter(
					({ method, path }) =>
						method === request.method && path === request.path,
				)
				.map(({ rules }) => bodyRuleViolations(rules, request.body)),
		);
		expect(sentWithRules).toEqual([[], []]);
	});

	it("records Cloudflare's 0 to 1 range on every origin and pool weight", () => {
		expect(
			bodyRules.map(({ description, rules }) => [
				description,
				rules.map(({ path }) => path),
			]),
		).toEqual([
			[
				"apply one weighted traffic routing rule",
				["$.random_steering.pool_weights.*"],
			],
			["create a pool for lifecycle apply", ["$.origins[*].weight"]],
			[
				"create a load balancer for lifecycle apply",
				["$.random_steering.pool_weights.*"],
			],
		]);
		expect(
			bodyRules.map(({ rules, body }) => bodyRuleViolations(rules, body)),
		).toEqual([[], [], []]);
	});

	it("reports a route weight sent where Cloudflare expects a fraction", () => {
		const poolCreate = bodyRules.find(
			({ description }) => description === "create a pool for lifecycle apply",
		);
		if (!poolCreate) throw new Error("pool create interaction is missing");

		expect(
			bodyRuleViolations(poolCreate.rules, {
				origins: [{ weight: 80 }, { weight: 0.5 }, { weight: "1" }],
			}),
		).toEqual([
			expect.stringContaining("80 fails regex"),
			'$.origins[*].weight: "1" fails number',
		]);
		expect(bodyRuleViolations(poolCreate.rules, { origins: [] })).toEqual([
			"$.origins[*].weight: no value",
		]);
	});
});
