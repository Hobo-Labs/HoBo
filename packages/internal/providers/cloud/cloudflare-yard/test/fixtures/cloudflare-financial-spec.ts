import type { FinancialPlan } from "@hobo/iac-alchemy";
import { expectPricingCoverage } from "@hobo/iac-alchemy-integration/testing/yard-plan";
export function expectCompleteCloudflarePricing(
	plan: FinancialPlan,
	resourceIds: readonly string[],
): void {
	expectPricingCoverage(
		plan,
		resourceIds.map((id) => [id, "4"]),
		"synthetic",
	);
}
