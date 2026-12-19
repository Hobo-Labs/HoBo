import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseRoutingPlan } from "@hobo/core";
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
import { createCloudflareTrafficRouting } from "../src/traffic-routing.js";

type CapturedBody = {
	readonly origins?: readonly { readonly weight: number }[];
	readonly random_steering?: {
		readonly pool_weights: Readonly<Record<string, number>>;
	};
};

function planFor(weights: readonly (number | undefined)[]) {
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
			rules: [{ backends, weightStrategy: "static" }],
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
