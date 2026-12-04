/** Catalog ranking and cost-optimality claims follow ADR-0167. A price
 * declaration and its quality travel through the same comparison. */
import { compareDecimal, parseDecimal, type Decimal } from "@hobo/pricing";
import type { ResourceDefinition } from "../registry/catalog.js";

/**
 * - `priced` — a usable price someone actually declared.
 * - `unpriced` — no price was stated. Distinct from a price of zero.
 * - `unparseable` — a price was stated and cannot be read. A defect, not a gap.
 */
export type PriceQuality = "priced" | "unpriced" | "unparseable";

/** The cost record as the catalog carries it, plus the explicit-zero escape. */
export interface DeclaredCost {
	readonly sku: string;
	readonly unit: string;
	readonly marginalPrice: string;
	readonly pricingStatus?: "unknown" | "estimate" | "verified-zero";
}

export interface PricedCandidate {
	readonly id: string;
	readonly cost: DeclaredCost;
}

export type CostClaimReason =
	| "unsupported-objective"
	| "no-candidates"
	| "unpriced-candidates"
	| "unparseable-prices";

export interface CostObjectiveInput {
	readonly objective: string;
	readonly candidates: readonly PricedCandidate[];
}

export interface CostObjectiveVerdict {
	/** Whether the outcome may be described as the cheapest option. */
	readonly claimable: boolean;
	/** Why not, when it may not be. */
	readonly reason?: CostClaimReason;
	/** Candidates that stated no price. Sorted. */
	readonly unpriced: readonly string[];
	/** Candidates whose stated price could not be read. Sorted. */
	readonly unparseable: readonly string[];
	/** The fraction of candidates that carried a usable price. */
	readonly coverage: number;
}

const NON_COST_OBJECTIVES: ReadonlySet<string> = new Set([
	"latency",
	"carbon",
	"single-provider",
	"maximize-credits",
]);

type CatalogPrice =
	| { quality: "priced"; amount: Decimal }
	| { quality: "unpriced" | "unparseable" };

function catalogPrice(cost: DeclaredCost): CatalogPrice {
	if (cost.pricingStatus === "unknown" || cost.marginalPrice.trim() === "")
		return { quality: "unpriced" };
	const amount = parseDecimal(cost.marginalPrice);
	if (amount === undefined || amount.coefficient < 0n)
		return { quality: "unparseable" };
	if (amount.coefficient === 0n) {
		return cost.pricingStatus === "verified-zero"
			? { quality: "priced", amount }
			: { quality: "unpriced" };
	}
	return cost.pricingStatus === "verified-zero"
		? { quality: "unparseable" }
		: { quality: "priced", amount };
}

export function classifyPriceQuality(cost: DeclaredCost): PriceQuality {
	return catalogPrice(cost).quality;
}

export function compareCatalogPrices(
	left: DeclaredCost,
	right: DeclaredCost,
): number {
	const a = catalogPrice(left);
	const b = catalogPrice(right);
	if (a.quality === "priced" && b.quality === "priced")
		return compareDecimal(a.amount, b.amount);
	return Number(b.quality === "priced") - Number(a.quality === "priced");
}

/** Read the quality of a catalog definition's price. */
export function definitionPriceQuality(
	definition: ResourceDefinition,
): PriceQuality {
	return classifyPriceQuality(definition.cost);
}

export function assessCostObjective(
	input: CostObjectiveInput,
): CostObjectiveVerdict {
	const unpriced: string[] = [];
	const unparseable: string[] = [];
	let priced = 0;

	for (const candidate of input.candidates) {
		const quality = classifyPriceQuality(candidate.cost);
		if (quality === "priced") priced += 1;
		else if (quality === "unpriced") unpriced.push(candidate.id);
		else unparseable.push(candidate.id);
	}

	unpriced.sort();
	unparseable.sort();

	const coverage =
		input.candidates.length === 0 ? 0 : priced / input.candidates.length;

	// Ranking by latency does not rest on price, so an unpriced candidate is
	// not this verdict's business.
	if (NON_COST_OBJECTIVES.has(input.objective))
		return { claimable: true, unpriced, unparseable, coverage };

	// A malformed price is reported ahead of a missing one: one is a typo
	// somebody can fix today, the other is a data-coverage problem somebody has
	// to resource.
	const reason: CostClaimReason | undefined =
		input.objective !== "min-cost"
			? "unsupported-objective"
			: input.candidates.length === 0
				? "no-candidates"
				: unparseable.length > 0
					? "unparseable-prices"
					: unpriced.length > 0
						? "unpriced-candidates"
						: undefined;

	return {
		claimable: reason === undefined,
		...(reason === undefined ? undefined : { reason }),
		unpriced,
		unparseable,
		coverage,
	};
}
