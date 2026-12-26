import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseRoutingPlan } from "@hobo/core";
import type { JsonObject, JsonValue } from "@hobo/core/json";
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
			const creates = init?.method === "POST";
			const poolCreate =
				creates && new URL(String(input)).pathname === POOLS_PATH;
			if (creates) (poolCreate ? pools : loadBalancers).push(body);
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
	const methods = () => world.calls.map(({ method }) => method);
	return { routing, plan, result, sent, methods };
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

	it("leaves a mapped load balancer in place on revoke and says it still serves", async () => {
		const { routing, plan, methods } = await steer(
			{ weightStrategy: "static" },
			{
				proxied: true,
				loadBalancerIdsByPlan: { "plan:checkout:units": "lb-proxied" },
			},
			[90, 10],
		);
		await expect(routing.revoke(plan.planId)).resolves.toEqual({
			ok: false,
			notes: [expect.stringContaining("still serves this route")],
		});
		await expect(routing.status(plan.planId)).resolves.toMatchObject({
			active: true,
		});
		expect(methods()).not.toContain("DELETE");
	});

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
				description: expect.stringMatching(
					/^hobo-managed route [0-9a-f]{24}$/u,
				),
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

type Answer = JsonValue | "unreachable" | "not json";

function answering(answer: (method: string, path: string) => Answer) {
	const calls: string[] = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		const path = new URL(String(input)).pathname.replace("/client/v4", "");
		const method = init?.method ?? "GET";
		calls.push(`${method} ${path}`);
		const reply = answer(method, path);
		if (reply === "unreachable") throw new Error("connection refused");
		return reply === "not json" ? new Response("<html>") : Response.json(reply);
	};
	return { calls, fetchImpl };
}

const success = (result: JsonValue): JsonValue => ({ success: true, result });
const LISTS = [
	"GET /zones/zone-a/load_balancers",
	"GET /accounts/account-a/load_balancers/pools",
];
const POOL_POST = "POST /accounts/account-a/load_balancers/pools";
const created = (method: string, path: string): Answer =>
	LISTS.includes(`${method} ${path}`)
		? success([])
		: success({ id: path.endsWith("/pools") ? "pool-new" : "lb-1" });

function routed(
	answer: (method: string, path: string) => Answer,
	options: Partial<CloudflareTrafficRoutingOptions> = {},
) {
	const { calls, fetchImpl } = answering(answer);
	const routing = createCloudflareTrafficRouting({
		apiToken: "test-token",
		zoneId: "zone-a",
		accountId: "account-a",
		fetchImpl,
		...options,
	});
	return { calls, routing };
}

describe("Cloudflare traffic routing refusals", () => {
	const BACKEND = {
		id: "backend:0",
		service: "checkout",
		endpoint: "https://origin-0.example.test",
	};
	const refusedPlan = (intent: JsonObject, backend: JsonObject = BACKEND) =>
		parseRoutingPlan({
			planId: "plan:checkout:units",
			intent: {
				service: "checkout.example.test",
				tenantId: "tenant-a",
				rules: [{ backends: [backend] }],
				...intent,
			},
			backends: [backend],
			createdAt: "2026-12-19T00:00:00.000Z",
		});

	it.each([
		[
			"a service that is no hostname",
			{ service: "checkout" },
			BACKEND,
			["service-hostname"],
		],
		[
			"only rules that match requests",
			{
				rules: [
					{ backends: [BACKEND], match: { pathPrefix: "/api" } },
					{ backends: [BACKEND], match: { headers: { "x-canary": "1" } } },
				],
			},
			BACKEND,
			["rules[0].path-prefix", "rules[1].header-match"],
		],
		[
			"a backend without an endpoint",
			{},
			{ id: "backend:0", service: "checkout" },
			["pool:backend:0", "endpoint:backend:0"],
		],
	])("sends nothing for %s", async (_name, intent, backend, unmet) => {
		const { calls, routing } = routed(created);
		await expect(
			routing.apply(refusedPlan(intent, backend)),
		).resolves.toMatchObject({ realized: "none", appliedRules: 0, unmet });
		expect(calls).toEqual([]);
	});

	it("applies the first unconditional rule and names what it leaves out", async () => {
		const { routing } = routed(created);
		const rule = { backends: [BACKEND] };
		await expect(
			routing.apply(
				refusedPlan({
					rules: [rule, rule],
					availability: { minHealthyBackends: 1 },
				}),
			),
		).resolves.toMatchObject({
			realized: "partial",
			unmet: ["multiple-rules", "availability-constraints"],
		});
	});

	it.each<[string, Answer]>([
		["an unreachable API", "unreachable"],
		["an answer that is not JSON", "not json"],
		["a refusal", { success: false }],
		["a pool without a result", { success: true }],
		["a pool without an id", success({ id: " " })],
	])("creates no load balancer after %s", async (_name, reply) => {
		const { calls, routing } = routed((method, path) =>
			method === "POST" ? reply : created(method, path),
		);
		await expect(routing.apply(planFor([1]))).resolves.toMatchObject({
			realized: "none",
			unmet: ["provider-api", "pool-create:backend:0"],
		});
		expect(calls).toEqual([...LISTS, POOL_POST]);
	});

	it("refuses other content under an active plan id", async () => {
		const { calls, routing } = routed(created);
		await routing.apply(planFor([1]));
		const sent = calls.length;
		await expect(routing.apply(planFor([2]))).resolves.toMatchObject({
			realized: "none",
			unmet: ["plan-id-conflict"],
		});
		expect(calls).toHaveLength(sent);
	});

	it.each<[string, Answer, JsonObject]>([
		["a pool flag", success({ healthy: false }), { healthy: false }],
		[
			"agreeing regions",
			success({ pop_health: { a: { healthy: true }, b: { healthy: true } } }),
			{ healthy: true },
		],
		[
			"one failing region",
			success({ pop_health: { a: { healthy: true }, b: { healthy: false } } }),
			{ healthy: false },
		],
		["regions without a flag", success({ pop_health: { a: {} } }), {}],
		["no health fields", success({}), {}],
		["no result", { success: true }, {}],
		[
			"a refusal",
			{ success: false },
			{ notes: ["Cloudflare pool-health failed (HTTP 200)"] },
		],
		[
			"an unreachable API",
			"unreachable",
			{ notes: ["Cloudflare pool-health request failed"] },
		],
	])(
		"reads health from %s and never guesses it",
		async (_name, reply, health) => {
			const { calls, routing } = routed(() => reply);
			await expect(
				routing.observeHealth(planFor([1]).planId, {
					"backend:0": "pool-1",
					"backend:1": " ",
				}),
			).resolves.toEqual([
				{ backendId: "backend:0", poolId: "pool-1", ...health },
			]);
			expect(calls).toHaveLength(1);
		},
	);

	it("keeps a route active when Cloudflare refuses to delete it", async () => {
		const { routing } = routed((method, path) =>
			method === "DELETE" ? { success: false } : created(method, path),
		);
		const plan = planFor([1]);
		await expect(routing.status(plan.planId)).resolves.toBeNull();
		await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
			ok: false,
			notes: ["routing plan not found"],
		});
		await routing.apply(plan);
		await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
			ok: false,
			notes: ["Cloudflare revoke failed (HTTP 200)"],
		});
	});
});
