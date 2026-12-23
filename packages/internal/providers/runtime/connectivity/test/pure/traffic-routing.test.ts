import { createMeteringBus, parseRoutingPlan } from "@hobo/core";
import {
	createInMemoryMeteringSink,
	createSimpleTrafficRouting,
} from "@hobo/fleet-network";
import type { ChaosInjection } from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import { createCloudflareTrafficRouting } from "../../src/traffic-routing/cloudflare.js";
import { checkedReplays, loadPact, replay } from "../support/pact-world.js";

const cloudflareApi = checkedReplays(
	loadPact("traffic-routing-cloudflare.pact.json"),
);

function cloudflare(...faults: ChaosInjection[]) {
	return cloudflareApi(faults);
}

const MAPPED_POOLS = {
	"backend:primary": "pool-primary",
	"backend:canary": "pool-canary",
};

function plan(
	steering: "static" | "prefer-healthy" | "latency" | "geography" = "static",
	match?: {
		readonly pathPrefix?: string;
		readonly headers?: Readonly<Record<string, string>>;
	},
) {
	const backends = [
		{
			id: "backend:primary",
			service: "checkout-primary",
			weight: 80,
			endpoint: "https://primary.example.test",
		},
		{
			id: "backend:canary",
			service: "checkout-canary",
			weight: 20,
			endpoint: "https://canary.example.test",
		},
	];
	return parseRoutingPlan({
		planId: "plan:checkout",
		intent: {
			service: "checkout.example.test",
			tenantId: "tenant-a",
			rules: [
				{
					...(match ? { match } : undefined),
					backends,
					weightStrategy: steering,
					...(steering === "geography"
						? {
								geographies: [
									{
										areas: ["western-europe", "GB"],
										backendIds: ["backend:canary", "backend:primary"],
									},
								],
							}
						: undefined),
				},
			],
		},
		backends,
		createdAt: "2026-08-03T15:00:00.000Z",
	});
}

describe("simple traffic routing", () => {
	it("applies static weights deterministically and supports status and revoke", async () => {
		const sink = createInMemoryMeteringSink();
		const routing = createSimpleTrafficRouting({
			metering: createMeteringBus([sink]),
		});
		const routingPlan = plan();

		await expect(routing.apply(routingPlan)).resolves.toMatchObject({
			planId: routingPlan.planId,
			provider: "simple",
			realized: "full",
			appliedRules: 1,
		});
		const first = routing.select(routingPlan.planId, "request-42");
		expect(first).not.toBeNull();
		expect(routing.select(routingPlan.planId, "request-42")?.id).toBe(
			first?.id,
		);
		expect(
			new Set(
				Array.from(
					{ length: 100 },
					(_, index) =>
						routing.select(routingPlan.planId, `request-${index}`)?.id,
				),
			),
		).toEqual(new Set(["backend:primary", "backend:canary"]));
		await expect(routing.status(routingPlan.planId)).resolves.toMatchObject({
			active: true,
			realized: "full",
		});
		expect(sink.events.map(({ eventType }) => eventType)).toEqual([
			"routing.plan.apply",
		]);

		await expect(routing.revoke(routingPlan.planId)).resolves.toEqual({
			ok: true,
			notes: [],
		});
		expect(routing.select(routingPlan.planId, "request-42")).toBeNull();
		await expect(routing.status(routingPlan.planId)).resolves.toMatchObject({
			active: false,
			realized: "none",
		});
	});

	it("degrades unsupported dynamic strategies to declared backend order", async () => {
		const routing = createSimpleTrafficRouting();
		const routingPlan = plan("prefer-healthy");

		await expect(routing.apply(routingPlan)).resolves.toMatchObject({
			realized: "partial",
			unmet: ["weightStrategy:prefer-healthy"],
		});
		expect(routing.select(routingPlan.planId, "any-key")?.id).toBe(
			"backend:primary",
		);
	});

	it("reports match rules as partial instead of claiming to evaluate them", async () => {
		const routing = createSimpleTrafficRouting();
		await expect(
			routing.apply(plan("static", { pathPrefix: "/api" })),
		).resolves.toMatchObject({
			realized: "partial",
			unmet: ["rules[0].path-prefix"],
		});
	});

	it("gives unweighted backends equal deterministic participation", async () => {
		const backends = [
			{ id: "backend:a", service: "checkout-a" },
			{ id: "backend:b", service: "checkout-b" },
		];
		const routingPlan = parseRoutingPlan({
			planId: "plan:unweighted",
			intent: {
				service: "checkout",
				tenantId: "tenant-a",
				rules: [{ backends }],
			},
			backends,
			createdAt: "2026-08-03T15:00:00.000Z",
		});
		const routing = createSimpleTrafficRouting();
		await routing.apply(routingPlan);

		expect(
			new Set(
				Array.from(
					{ length: 20 },
					(_, index) => routing.select(routingPlan.planId, `key-${index}`)?.id,
				),
			),
		).toEqual(new Set(["backend:a", "backend:b"]));
	});

	it("reports multi-rule selection as partial", async () => {
		const backends = [{ id: "backend:a", service: "checkout-a" }];
		const routingPlan = parseRoutingPlan({
			planId: "plan:multiple-rules",
			intent: {
				service: "checkout",
				tenantId: "tenant-a",
				rules: [{ backends }, { backends }],
			},
			backends,
			createdAt: "2026-08-03T15:00:00.000Z",
		});

		await expect(
			createSimpleTrafficRouting().apply(routingPlan),
		).resolves.toMatchObject({
			realized: "partial",
			appliedRules: 0,
			unmet: ["multiple-rules"],
		});
	});

	it("keeps applied state when metering delivery fails", async () => {
		const routing = createSimpleTrafficRouting({
			metering: {
				emit() {
					throw new Error("meter unavailable");
				},
			},
		});
		const routingPlan = plan();

		await expect(routing.apply(routingPlan)).resolves.toMatchObject({
			realized: "full",
		});
		await expect(routing.status(routingPlan.planId)).resolves.toMatchObject({
			active: true,
		});
	});
});

describe("Cloudflare traffic routing", () => {
	it("denies apply without credentials and never calls the provider", async () => {
		const sink = createInMemoryMeteringSink();
		let fetches = 0;
		const routing = createCloudflareTrafficRouting({
			zoneId: "zone-a",
			metering: createMeteringBus([sink]),
			fetchImpl: async () => {
				fetches += 1;
				throw new Error("must not fetch");
			},
		});

		const result = await routing.apply(plan());
		expect(result).toMatchObject({
			provider: "cloudflare",
			realized: "none",
			appliedRules: 0,
		});
		expect(result.unmet).toContain("credentials");
		expect(fetches).toBe(0);
		expect(sink.events.map(({ eventType }) => eventType)).toEqual([
			"routing.plan.deny",
		]);
	});

	it("applies, observes, and revokes one provider route without leaking credentials", async () => {
		const token = "test-token";
		const sink = createInMemoryMeteringSink();
		const { calls, fetchImpl } = cloudflare();
		const routing = createCloudflareTrafficRouting({
			apiToken: token,
			zoneId: "zone-a",
			loadBalancerIdsByPlan: { "plan:checkout": "lb-weighted" },
			poolIdsByBackend: MAPPED_POOLS,
			apiBase: "https://cloudflare.example.test/client/v4",
			metering: createMeteringBus([sink]),
			fetchImpl,
		});
		const routingPlan = plan();

		const applied = await routing.apply(routingPlan);
		expect(applied).toMatchObject({
			provider: "cloudflare",
			realized: "full",
			appliedRules: 1,
			capabilities: ["weighted-backends"],
		});
		await expect(routing.status(routingPlan.planId)).resolves.toMatchObject({
			active: true,
			realized: "full",
		});
		await expect(routing.revoke(routingPlan.planId)).resolves.toEqual({
			ok: true,
			notes: [],
		});
		expect(calls.map(({ method }) => method)).toEqual(["PUT", "GET", "DELETE"]);
		expect(calls[0]?.url).toBe(
			"https://cloudflare.example.test/client/v4/zones/zone-a/load_balancers/lb-weighted",
		);
		expect(calls[0]?.headers.authorization).toBe(`Bearer ${token}`);
		expect(calls[0]?.body).not.toContain(token);
		expect(JSON.parse(calls[0]?.body ?? "null")).toMatchObject({
			default_pools: ["pool-primary", "pool-canary"],
			fallback_pool: "pool-primary",
			steering_policy: "random",
			random_steering: {
				pool_weights: { "pool-primary": 0.8, "pool-canary": 0.2 },
			},
		});
		expect(JSON.stringify({ applied, events: sink.events })).not.toContain(
			token,
		);
	});

	it("observe.health reads pool health for applied pool map", async () => {
		const routing = createCloudflareTrafficRouting({
			apiToken: "test-token",
			zoneId: "zone-a",
			accountId: "account-a",
			poolIdsByBackend: MAPPED_POOLS,
			loadBalancerIdsByPlan: { "plan:checkout": "lb-weighted" },
			apiBase: "https://cloudflare.example.test/client/v4",
			fetchImpl: cloudflare().fetchImpl,
		});
		await routing.apply(plan());
		const observations = await routing.observeHealth("plan:checkout");
		expect(observations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					backendId: "backend:primary",
					healthy: true,
					poolId: "pool-primary",
				}),
				expect.objectContaining({
					backendId: "backend:canary",
					healthy: false,
					poolId: "pool-canary",
				}),
			]),
		);
	});

	it("creates pools and load balancer when mappings are absent (lifecycle)", async () => {
		const { calls, fetchImpl } = cloudflare();
		const routing = createCloudflareTrafficRouting({
			apiToken: "test-token",
			zoneId: "zone-a",
			accountId: "account-a",
			apiBase: "https://cloudflare.example.test/client/v4",
			fetchImpl,
		});
		const routingPlan = plan();
		await expect(routing.apply(routingPlan)).resolves.toMatchObject({
			realized: "full",
			appliedRules: 1,
		});
		expect(calls.filter(({ method }) => method === "POST")).toHaveLength(3);
		expect(calls.some(({ url }) => url.includes("/accounts/account-a/"))).toBe(
			true,
		);
		await expect(routing.revoke(routingPlan.planId)).resolves.toEqual({
			ok: true,
			notes: [],
		});
	});

	it("does not claim health-aware routing without configured pool monitors", async () => {
		const routing = createCloudflareTrafficRouting({
			apiToken: "test-token",
			zoneId: "zone-a",
			loadBalancerIdsByPlan: { "plan:checkout": "lb-weighted" },
			poolIdsByBackend: MAPPED_POOLS,
			fetchImpl: cloudflare().fetchImpl,
		});

		await expect(routing.apply(plan("prefer-healthy"))).resolves.toMatchObject({
			realized: "partial",
			unmet: ["health-monitoring"],
			capabilities: ["weighted-backends"],
		});
	});

	it("sends geography and latency steering and matches each readback", async () => {
		for (const [steering, loadBalancer, policy, capability] of [
			["geography", "lb-geography", "geo", "geography-aware"],
			["latency", "lb-latency", "dynamic_latency", "latency-aware"],
		] as const) {
			const { calls, fetchImpl } = cloudflare();
			const routing = createCloudflareTrafficRouting({
				apiToken: "test-token",
				zoneId: "zone-a",
				loadBalancerIdsByPlan: { "plan:checkout": loadBalancer },
				poolIdsByBackend: MAPPED_POOLS,
				trafficSteering: "geo-and-latency",
				healthChecksConfigured: true,
				fetchImpl,
			});
			await expect(routing.apply(plan(steering))).resolves.toMatchObject({
				realized: "partial",
				unmet: ["weighted-backends"],
				capabilities: [capability, "health-aware"],
			});
			expect(JSON.parse(calls[0]?.body ?? "null")).toMatchObject({
				steering_policy: policy,
			});
			await expect(routing.status("plan:checkout")).resolves.toMatchObject({
				active: true,
				notes: [
					"Cloudflare applied the provider-safe subset of the routing plan",
				],
			});
		}
	});

	it("reports a provider-safe partial result for latency without the steering entitlement", async () => {
		const routing = createCloudflareTrafficRouting({
			apiToken: "test-token",
			zoneId: "zone-a",
			loadBalancerIdsByPlan: { "plan:checkout": "lb-weighted" },
			poolIdsByBackend: MAPPED_POOLS,
			fetchImpl: cloudflare().fetchImpl,
		});

		await expect(routing.apply(plan("latency"))).resolves.toMatchObject({
			realized: "partial",
			appliedRules: 1,
			unmet: [
				"weightStrategy:latency",
				"plan:traffic-steering",
				"health-monitoring",
			],
		});
	});

	it("refuses to post when a backend has no pool mapping and no accountId for create", async () => {
		const { calls, fetchImpl } = cloudflare();
		const routing = createCloudflareTrafficRouting({
			apiToken: "test-token",
			zoneId: "zone-a",
			poolIdsByBackend: { "backend:primary": "pool-primary" },
			fetchImpl,
		});

		await expect(routing.apply(plan())).resolves.toMatchObject({
			realized: "none",
			appliedRules: 0,
			unmet: expect.arrayContaining(["pool:backend:canary", "accountId"]),
		});
		expect(calls).toHaveLength(0);
	});

	it("fails closed on a Cloudflare error envelope without echoing provider details", async () => {
		const token = "cf-secret-token";
		const successFalseWithAnId: typeof fetch = async () =>
			Response.json({
				success: false,
				result: { id: "must-not-accept" },
				errors: [{ message: `provider echoed ${token}` }],
			});
		const routing = createCloudflareTrafficRouting({
			apiToken: token,
			zoneId: "zone-a",
			loadBalancerIdsByPlan: { "plan:checkout": "load-balancer-a" },
			poolIdsByBackend: MAPPED_POOLS,
			fetchImpl: successFalseWithAnId,
		});

		const result = await routing.apply(plan());
		expect(result).toMatchObject({
			realized: "none",
			appliedRules: 0,
			unmet: ["provider-api"],
		});
		expect(JSON.stringify(result)).not.toContain(token);
	});

	it("fails closed when Cloudflare refuses the request", async () => {
		const routing = createCloudflareTrafficRouting({
			apiToken: "test-token",
			zoneId: "zone-a",
			loadBalancerIdsByPlan: { "plan:checkout": "lb-weighted" },
			poolIdsByBackend: MAPPED_POOLS,
			fetchImpl: cloudflare({ at: 0, fault: "server-error" }).fetchImpl,
		});

		await expect(routing.apply(plan())).resolves.toMatchObject({
			realized: "none",
			appliedRules: 0,
			unmet: ["provider-api"],
			notes: ["Cloudflare apply failed (HTTP 500)"],
		});
	});

	it("reuses an active plan id and rejects duplicate pool mappings", async () => {
		const duplicated = cloudflare();
		const routing = createCloudflareTrafficRouting({
			apiToken: "test-token",
			zoneId: "zone-a",
			loadBalancerIdsByPlan: { "plan:checkout": "lb-weighted" },
			poolIdsByBackend: {
				"backend:primary": "pool-shared",
				"backend:canary": "pool-shared",
			},
			fetchImpl: duplicated.fetchImpl,
		});

		await expect(routing.apply(plan())).resolves.toMatchObject({
			realized: "none",
			unmet: ["duplicate-pool:pool-shared"],
		});
		expect(duplicated.calls).toHaveLength(0);

		const reused = cloudflare();
		const idempotent = createCloudflareTrafficRouting({
			apiToken: "test-token",
			zoneId: "zone-a",
			loadBalancerIdsByPlan: { "plan:checkout": "lb-weighted" },
			poolIdsByBackend: MAPPED_POOLS,
			fetchImpl: reused.fetchImpl,
		});
		const routingPlan = plan();
		await idempotent.apply(routingPlan);
		await idempotent.apply(routingPlan);
		expect(reused.calls).toHaveLength(2);
	});

	it("does not turn a completed Cloudflare apply into failure when metering fails", async () => {
		const { calls, fetchImpl } = cloudflare();
		const routing = createCloudflareTrafficRouting({
			apiToken: "test-token",
			zoneId: "zone-a",
			loadBalancerIdsByPlan: { "plan:checkout": "lb-weighted" },
			poolIdsByBackend: MAPPED_POOLS,
			metering: {
				emit() {
					throw new Error("meter unavailable");
				},
			},
			fetchImpl,
		});
		const routingPlan = plan();

		await expect(routing.apply(routingPlan)).resolves.toMatchObject({
			realized: "full",
		});
		await routing.apply(routingPlan);
		expect(calls).toHaveLength(2);
	});

	it("degrades status when Cloudflare changes the steering policy", async () => {
		const routing = createCloudflareTrafficRouting({
			apiToken: "test-token",
			zoneId: "zone-a",
			loadBalancerIdsByPlan: { "plan:checkout": "lb-drifted" },
			poolIdsByBackend: MAPPED_POOLS,
			fetchImpl: cloudflare().fetchImpl,
		});
		const routingPlan = plan();
		await routing.apply(routingPlan);

		await expect(routing.status(routingPlan.planId)).resolves.toMatchObject({
			active: true,
			realized: "partial",
		});
	});

	it("reports a request the pact does not record", async () => {
		const unchecked = replay(loadPact("traffic-routing-cloudflare.pact.json"));
		const routing = createCloudflareTrafficRouting({
			apiToken: "another-token",
			zoneId: "zone-a",
			loadBalancerIdsByPlan: { "plan:checkout": "lb-weighted" },
			poolIdsByBackend: MAPPED_POOLS,
			fetchImpl: unchecked.fetchImpl,
		});
		await routing.apply(plan());
		expect(unchecked.world.fidelityViolations()).toEqual([
			expect.objectContaining({
				kind: "header-mismatch",
				method: "PUT",
				path: "/client/v4/zones/zone-a/load_balancers/lb-weighted",
			}),
		]);
	});
});
