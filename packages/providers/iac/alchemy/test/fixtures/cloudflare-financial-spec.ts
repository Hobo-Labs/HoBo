import { expect } from "vitest";
import {
	createIacFinancialServices,
	type IacFinancialServicesOptions,
} from "../../../../../economics/broker/src/iac-financial-services.js";
import {
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "../../../../../economics/pricing/test/fixtures.js";
import type { FinancialPlan } from "../../src/index.js";

export function expectCompleteCloudflarePricing(
	plan: FinancialPlan,
	resourceIds: readonly string[],
): void {
	const base = {
		authority: {} as IacFinancialServicesOptions["authority"],
		now: () => "2026-01-02T00:00:00Z",
		verifyLiability: () => false,
		authorize: () => {
			throw Error("unexpected authorization");
		},
		issueLiability: () => {
			throw Error("unexpected liability");
		},
	};
	expect(createIacFinancialServices(base).assess(plan)).toMatchObject({
		quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
		admissionPath: { kind: "unavailable", code: "PRICING_MODEL_UNAVAILABLE" },
		budget: { evaluation: "not-evaluated", reservation: "not-created" },
	});
	const unpriced = {
		authorize: () => {
			throw Error("unexpected authorization");
		},
	};
	expect(
		createIacFinancialServices({ ...base, unpriced }).assess(plan),
	).toMatchObject({
		admissionPath: {
			kind: "unpriced-policy",
			budget: "bypassed-if-authorized",
		},
		budget: { evaluation: "not-evaluated", reservation: "not-created" },
	});
	const scenario = makeScenario({
		charges: [perUnitCharge("runtime", "minute", "0.25")],
		candidate: Array.from({ length: resourceIds.length }, () =>
			workload("agreement-a", [usage("minute", "4", "minute")]),
		),
	});
	const product = scenario.catalog?.products[0],
		agreement = scenario.state?.agreements[0];
	if (!product || !agreement) throw Error("pricing fixture missing");
	product.id = "synthetic";
	product.providerId = "cloudflare";
	agreement.productId = "synthetic";
	for (const candidate of scenario.candidate)
		candidate.productRef = "synthetic";
	rehashScenario(scenario);
	const bindings = resourceIds.map((resourceId, candidateIndex) => ({
		resourceId,
		candidateIndex,
	}));
	const pricing = { modelId: "terms", revision: "1", scenario, bindings };
	for (let missing = 0; missing < bindings.length; missing++) {
		const partial = createIacFinancialServices({
			...base,
			unpriced,
			pricing: {
				...pricing,
				bindings: bindings.filter((_, index) => index !== missing),
			},
		}).assess(plan);
		expect(partial).toMatchObject({
			quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
			admissionPath: {
				kind: "unavailable",
				code: "TARGET_PRICING_INCOMPLETE",
			},
			budget: { evaluation: "not-evaluated", reservation: "not-created" },
		});
	}
	expect(
		createIacFinancialServices({ ...base, pricing }).assess(plan),
	).toMatchObject({
		quote: { ok: true },
		admissionPath: { kind: "bounded-budget", budget: "evaluation-required" },
		budget: { evaluation: "not-evaluated", reservation: "not-created" },
	});
}
