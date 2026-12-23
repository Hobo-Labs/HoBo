import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseRoutingPlan } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	type CloudflareTrafficRoutingOptions,
	cloudflareTrafficRoutingProfile,
	createCloudflareTrafficRouting,
} from "../src/traffic-routing.js";

type CapturedBody = {
	readonly origins?: readonly { readonly weight: number }[];
	readonly random_steering?: {
		readonly pool_weights: Readonly<Record<string, number>>;
	};
};

function planFor(
	weights: readonly (number | undefined)[],
	steering: JsonObject = { weightStrategy: "static" },
) {
	const backends = weights.map((weight, index) => ({
		id: `backend:${index}`,
		service: "checkout",
		endpoint: `https://origin-${index}.example.test`,
		...(weight === undefined ? undefined : { weight }),
	}));
	return parseRoutingPlan({
		planId: "plan:checkout:units",
		intent: {
			service: "checkout.example.test",
			tenantId: "tenant-a",
			rules: [{ backends, ...steering }],
		},
		backends,
		createdAt: "2026-12-19T00:00:00.000Z",
	});
}

const LOAD_BALANCING_PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-cloudflare-load-balancing.pact.json",
		import.meta.url,
	),
);
const LOAD_BALANCING_PACT = parsePactDocument(
	JSON.parse(readFileSync(LOAD_BALANCING_PACT_PATH, "utf8")),
	LOAD_BALANCING_PACT_PATH,
);
const POOLS_PATH = "/client/v4/accounts/account-a/load_balancers/pools";
const POOL_CREATE = `POST ${POOLS_PATH}`;
const ANY_SPLIT = "create a random-steering load balancer";

function pactWithout(description: string): PactDocument {
	return {
		...LOAD_BALANCING_PACT,
		interactions: LOAD_BALANCING_PACT.interactions.filter(
			(interaction) => interaction.description !== description,
		),
	};
}

function poolCreateAnsweredByPool(ordinal: number): PactLifecycle {
	return {
		initial: "absent",
		created: "present",
		creates: [POOL_CREATE],
		answers: {
			absent: {
				[POOL_CREATE]: `create pool ${ordinal} with its sole origin at full share`,
			},
		},
		transitions: { [POOL_CREATE]: "present" },
	};
}

async function applyAndReplay(
	weights: readonly (number | undefined)[],
	pact: PactDocument = LOAD_BALANCING_PACT,
) {
	const pools: CapturedBody[] = [];
	const loadBalancers: CapturedBody[] = [];
	const worlds: PactWorld[] = [];
	const routing = createCloudflareTrafficRouting({
		apiToken: "test-token",
		zoneId: "zone-a",
		accountId: "account-a",
		fetchImpl: async (input, init) => {
			const body: CapturedBody = JSON.parse(String(init?.body ?? "{}"));
			const poolCreate = new URL(String(input)).pathname === POOLS_PATH;
			(poolCreate ? pools : loadBalancers).push(body);
			const world = pactBackedTransport(
				pact,
				poolCreate ? { lifecycle: poolCreateAnsweredByPool(pools.length) } : {},
			);
			worlds.push(world);
			return world.fetchImpl(input, init);
		},
	});
	const result = await routing.apply(planFor(weights));
	return {
		result,
		pools,
		loadBalancers,
		unmatched: worlds.reduce((sum, world) => sum + world.countUnmatched(), 0),
		violations: worlds.flatMap((world) => world.fidelityViolations()),
	};
}

const routeWeights = fc.array(
	fc.option(fc.integer({ min: 1, max: 100 }), { nil: undefined }),
	{ minLength: 1, maxLength: 8 },
);

describe("Cloudflare load-balancing units", () => {
	it("sends 80/20 as one full-share origin per pool and pool weights of 0.8 and 0.2", async () => {
		const { result, pools, loadBalancers, unmatched, violations } =
			await applyAndReplay([80, 20], pactWithout(ANY_SPLIT));

		expect(unmatched).toBe(0);
		expect(violations).toEqual([]);
		expect(result.realized).toBe("full");

		expect(
			pools.map(({ origins }) => origins?.map(({ weight }) => weight)),
		).toEqual([[1], [1]]);
		expect(loadBalancers[0]?.random_steering?.pool_weights).toEqual({
			"pool-1": 0.8,
			"pool-2": 0.2,
		});
	});

	it("keeps every weight in Cloudflare's 0 to 1 range and matches the requested split", async () => {
		await fc.assert(
			fc.asyncProperty(routeWeights, async (weights) => {
				const { result, pools, loadBalancers, unmatched, violations } =
					await applyAndReplay(weights);
				expect(unmatched).toBe(0);
				expect(violations).toEqual([]);
				expect(result.realized).toBe("full");

				const originWeights = pools.flatMap(
					({ origins }) => origins?.map(({ weight }) => weight) ?? [],
				);
				expect(originWeights).toEqual(weights.map(() => 1));

				const poolWeights = Object.values(
					loadBalancers[0]?.random_steering?.pool_weights ?? {},
				);
				const requested = weights.map((weight) => weight ?? 1);
				const total = requested.reduce((sum, weight) => sum + weight, 0);
				expect(poolWeights).toHaveLength(requested.length);
				for (const [index, share] of poolWeights.entries()) {
					expect(share).toBeGreaterThanOrEqual(0);
					expect(share).toBeLessThanOrEqual(1);
					expect(share).toBeCloseTo((requested[index] ?? 0) / total, 12);
				}
			}),
			{ numRuns: 200 },
		);
	});
});

const GEOGRAPHY = {
	weightStrategy: "geography",
	geographies: [
		{ areas: ["western-europe"], backendIds: ["backend:1", "backend:0"] },
		{ areas: ["US", "CA"], backendIds: ["backend:0"] },
	],
};
const LATENCY = { weightStrategy: "latency" };
const STEERED = {
	trafficSteering: "geo-and-latency",
	healthChecksConfigured: true,
} as const;
const MAPPED_POOLS = { "backend:0": "pool-1", "backend:1": "pool-2" };

async function steer(
	rule: JsonObject,
	options: Partial<CloudflareTrafficRoutingOptions>,
	weights: readonly (number | undefined)[] = [undefined, undefined],
) {
	const sent: JsonObject[] = [];
	const world = pactBackedTransport(LOAD_BALANCING_PACT);
	const routing = createCloudflareTrafficRouting({
		apiToken: "test-token",
		zoneId: "zone-a",
		poolIdsByBackend: MAPPED_POOLS,
		fetchImpl: (input, init) => {
			if (init?.body) sent.push(JSON.parse(String(init.body)));
			return world.fetchImpl(input, init);
		},
		...options,
	});
	const plan = planFor(weights, rule);
	const result = await routing.apply(plan);
	expect(world.countUnmatched()).toBe(0);
	expect(world.fidelityViolations()).toEqual([]);
	return { routing, plan, result, sent };
}

describe("Cloudflare proxied load balancers", () => {
	it.each([
		{ loadBalancer: "lb-proxied", realized: "full" },
		{ loadBalancer: "lb-unproxied", realized: "partial" },
	])(
		"keeps $loadBalancer proxied on update and reports $realized on readback",
		async ({ loadBalancer, realized }) => {
			const { routing, plan, result, sent } = await steer(
				{ weightStrategy: "static" },
				{
					proxied: true,
					loadBalancerIdsByPlan: { "plan:checkout:units": loadBalancer },
				},
				[90, 10],
			);
			expect(result.realized).toBe("full");
			expect(sent).toMatchObject([{ proxied: true }]);
			await expect(routing.status(plan.planId)).resolves.toMatchObject({
				active: true,
				realized,
			});
		},
	);

	it("leaves the proxy setting out of the request when the caller sets none", async () => {
		const { sent } = await steer(LATENCY, STEERED);
		expect(sent[0]).not.toHaveProperty("proxied");
	});
});

describe("Cloudflare traffic steering", () => {
	it("steers areas to their pools in failover order and matches the readback", async () => {
		const { routing, plan, result, sent } = await steer(GEOGRAPHY, STEERED);
		expect(result).toMatchObject({
			realized: "full",
			capabilities: ["geography-aware", "health-aware"],
		});
		expect(sent).toEqual([
			{
				name: "checkout.example.test",
				default_pools: ["pool-1", "pool-2"],
				fallback_pool: "pool-1",
				enabled: true,
				steering_policy: "geo",
				location_strategy: { mode: "resolver_ip", prefer_ecs: "geo" },
				region_pools: { WEU: ["pool-2", "pool-1"] },
				country_pools: { US: ["pool-1"], CA: ["pool-1"] },
			},
		]);
		await expect(routing.status(plan.planId)).resolves.toMatchObject({
			active: true,
			realized: "full",
		});
	});

	it("reports that unmonitored pools cannot fail over within an area", async () => {
		const { result } = await steer(GEOGRAPHY, {
			trafficSteering: "geo-and-latency",
		});
		expect(result).toMatchObject({
			realized: "partial",
			unmet: ["health-monitoring"],
			capabilities: ["geography-aware"],
		});
	});

	it("reports drift when the observed areas differ from the plan", async () => {
		const { routing, plan } = await steer(
			{
				weightStrategy: "geography",
				geographies: [
					{ areas: ["western-europe"], backendIds: ["backend:1", "backend:0"] },
				],
			},
			STEERED,
		);
		await expect(routing.status(plan.planId)).resolves.toMatchObject({
			realized: "partial",
			notes: ["Cloudflare observed configuration does not match the plan"],
		});
	});

	it("steers by measured latency when pools are monitored", async () => {
		const { result, sent } = await steer(LATENCY, STEERED);
		expect(result).toMatchObject({
			realized: "full",
			capabilities: ["latency-aware", "health-aware"],
		});
		expect(sent[0]).toMatchObject({ steering_policy: "dynamic_latency" });
	});

	it("refuses a geography rule the declared plan cannot steer", async () => {
		const { result, sent } = await steer(GEOGRAPHY, {});
		expect(result).toMatchObject({
			realized: "none",
			unmet: ["weightStrategy:geography", "plan:traffic-steering"],
		});
		expect(sent).toEqual([]);
	});

	it.each([
		[{}, ["plan:traffic-steering", "health-monitoring"]],
		[{ healthChecksConfigured: true }, ["plan:traffic-steering"]],
		[{ trafficSteering: "geo-and-latency" as const }, ["health-monitoring"]],
	])(
		"falls back to a weighted split for latency with %o",
		async (options, missing) => {
			const { result, sent } = await steer(LATENCY, options);
			expect(result).toMatchObject({
				realized: "partial",
				unmet: ["weightStrategy:latency", ...missing],
				capabilities: ["weighted-backends"],
			});
			expect(sent[0]).toMatchObject({ steering_policy: "random" });
		},
	);

	it.each([GEOGRAPHY, LATENCY])(
		"reports weights the steering policy ignores for $weightStrategy",
		async (rule) => {
			const { result } = await steer(rule, STEERED, [80, 20]);
			expect(result).toMatchObject({
				realized: "partial",
				unmet: ["weighted-backends"],
			});
		},
	);

	it("offers lb.locality only with the steering entitlement", () => {
		const offered = (steering: "standard" | "geo-and-latency") =>
			cloudflareTrafficRoutingProfile(steering).offerings.map(({ id }) => id);
		expect(offered("standard")).not.toContain("lb.locality");
		expect(offered("geo-and-latency")).toContain("lb.locality");
	});
});
