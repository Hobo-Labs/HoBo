import { create } from "@bufbuild/protobuf";
import { matchResource } from "@hobo/control-plane";
import {
	type BrokerCatalog,
	type BrokerCatalogDefinition,
	type BrokerQuoteContext,
	createBroker,
} from "@hobo/economics-broker";
import {
	QuoteVectorSchema,
	quoteHashOf,
	RATING_ALGORITHM_VERSION,
} from "@hobo/economics-pricing";
import { describe, expect, it, vi } from "vitest";
import { defineResource } from "../src/resource.js";

const definition: BrokerCatalogDefinition = {
	id: "provider:service",
	providerId: "provider",
	port: "service",
	features: [],
	regions: ["region"],
	cost: { sku: "paid", unit: "hour", marginalPrice: "1" },
	satisfies: () => ({ kind: "full" }),
};
const catalog: BrokerCatalog = {
	catalogHash: "sha256:catalog",
	definitions: () => [definition],
};
const policies = {
	schemaVersion: "hobo.broker/v1",
	brokerId: "broker:test",
	placementPolicies: [
		{ id: "all", scopeKind: "bindle", objective: "min-cost" },
	],
	billing: {
		quota: "q",
		quotaUsed: 0,
		quotaLimit: 10,
		budgetUsd: 10,
		spendCapUsd: 10,
	},
	delivery: {
		reconcilerMode: "publisher",
		publisher: { target: "argo-cd", repository: "https://example.test/repo" },
		syncMode: "auto",
		prune: false,
	},
};
const request = {
	schemaVersion: "hobo.broker/v1",
	requestId: "req-1",
	scope: { bindleId: "bindle" },
	requirements: [{ resourceId: "api", port: "service", features: [] }],
	spendEstimateUsd: 0,
};
const common = {
	policies,
	catalog,
	stationId: "station:test",
	railHash: `sha256:${"a".repeat(64)}`,
};
function brokerFor(definitions: BrokerCatalogDefinition[]) {
	return createBroker({
		...common,
		catalog: { catalogHash: "sha256:catalog", definitions: () => definitions },
		trustCallerEstimates: true,
	});
}

function quote(amount: string) {
	const value = create(QuoteVectorSchema, {
		schema: "hobo.pricing.quote/v1",
		ratingAlgorithmVersion: RATING_ALGORITHM_VERSION,
		incremental: { billed: { decimal: amount, currency: "USD" } },
		eligibility: { eligible: true },
	});
	value.quoteHash = quoteHashOf(value);
	return value;
}

describe("SDK resource declarations through the broker", () => {
	it("routes SDK declarations only when their resource price is available", async () => {
		const unknown = defineResource({
			type: "service",
			regions: ["region"],
			with: { providerId: "unknown" },
		});
		const unverifiedZero = defineResource({
			type: "service",
			regions: ["region"],
			with: {
				providerId: "zero",
				cost: { sku: "zero", unit: "hour", marginalPrice: "0" },
			},
		});
		for (const candidate of [unknown, unverifiedZero]) {
			const result = await brokerFor([candidate]).resolve(request);
			expect(candidate.cost.pricingStatus).toBe("unknown");
			expect(result.outcome).toBe("rejected");
			expect(result.rejection?.reasons[0]?.code).toBe(
				"catalog-price-unavailable",
			);
		}
		const priced = defineResource({
			type: "service",
			regions: ["region"],
			with: {
				providerId: "paid",
				cost: { sku: "paid", unit: "hour", marginalPrice: "1" },
			},
		});
		const free = defineResource({
			type: "service",
			regions: ["region"],
			with: {
				providerId: "free",
				cost: {
					sku: "free",
					unit: "hour",
					marginalPrice: "0",
					pricingStatus: "verified-zero",
				},
			},
		});
		expect(priced.cost.pricingStatus).toBe("estimate");
		expect((await brokerFor([priced]).resolve(request)).outcome).toBe(
			"resolved",
		);
		expect((await brokerFor([free]).resolve(request)).outcome).toBe("resolved");
		const plan = matchResource(
			{
				name: "api",
				port: "service",
				require: [],
				prefer: [],
				negotiation: "require",
				deps: [],
				objective: "min-cost",
			},
			{
				catalogHash: "sha256:catalog",
				definitions: () => [unknown, priced],
				providers: () => ["unknown", "paid"],
			},
		);
		expect(plan.ok).toBe(true);
		if (plan.ok) {
			expect(plan.definition.providerId).toBe("paid");
			expect(plan.decision.rationale).toContain("unpriced-candidates");
		}
	});
	it("quotes an SDK resource with an incomplete price without inventing a free offer", async () => {
		const cost = { sku: "rate", unit: "hour", marginalPrice: "1" };
		Reflect.deleteProperty(cost, "unit");
		const candidate = defineResource({
			type: "service",
			regions: ["region"],
			with: { providerId: "example", cost },
		});
		const seen = vi.fn((context: BrokerQuoteContext) => {
			expect(context.placements[0]).toMatchObject({
				pricingStatus: "unknown",
				unit: "unknown",
				marginalPrice: "",
			});
			return quote("2");
		});
		const broker = createBroker({
			...common,
			catalog: {
				catalogHash: "sha256:catalog",
				definitions: () => [candidate],
			},
			pricingAuthority: {
				quote: seen,
				attest: () => ({ liabilityBoundUsd: "3" }),
			},
		});
		expect((await broker.resolve(request)).outcome).toBe("resolved");
		expect(seen).toHaveBeenCalledOnce();
	});
});
