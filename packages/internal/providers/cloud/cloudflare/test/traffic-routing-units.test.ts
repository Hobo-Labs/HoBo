import { parseRoutingPlan } from "@hobo/core";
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

async function applyAndCapture(weights: readonly (number | undefined)[]) {
	const pools: CapturedBody[] = [];
	const loadBalancers: CapturedBody[] = [];
	const routing = createCloudflareTrafficRouting({
		apiToken: "test-token",
		zoneId: "zone-a",
		accountId: "account-a",
		fetchImpl: async (input, init) => {
			const url = String(input);
			const body: CapturedBody = JSON.parse(String(init?.body ?? "{}"));
			const target = url.endsWith("/load_balancers/pools")
				? pools
				: loadBalancers;
			target.push(body);
			return Response.json({
				success: true,
				result: { id: `${target === pools ? "pool" : "lb"}-${target.length}` },
			});
		},
	});
	const result = await routing.apply(planFor(weights));
	return { result, pools, loadBalancers };
}

const routeWeights = fc.array(
	fc.option(fc.integer({ min: 1, max: 100 }), { nil: undefined }),
	{ minLength: 1, maxLength: 8 },
);

describe("Cloudflare load-balancing units", () => {
	it("sends 80/20 as one full-share origin per pool and pool weights of 0.8 and 0.2", async () => {
		const { pools, loadBalancers } = await applyAndCapture([80, 20]);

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
				const { result, pools, loadBalancers } = await applyAndCapture(weights);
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
