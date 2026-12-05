import { isUnavailablePricingUnit, MAX_PRICING_UNIT_LENGTH } from "@hobo/core";
import type { ResourceDefinition } from "../registry/catalog.js";

export type PriceQuality = "priced" | "unpriced" | "unparseable";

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
	| "no-candidates"
	| "unpriced-candidates"
	| "unparseable-prices";

export interface CostObjectiveInput {
	readonly objective: string;
	readonly candidates: readonly PricedCandidate[];
}

export interface CostObjectiveVerdict {
	readonly claimable: boolean;
	readonly reason?: CostClaimReason;
	readonly unpriced: readonly string[];
	readonly unparseable: readonly string[];
	readonly coverage: number;
}

const COST_OBJECTIVES: ReadonlySet<string> = new Set(["cost", "min-cost"]);
const CATALOG_DECIMAL = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u;
const MAX_CATALOG_DECIMAL_LENGTH = 128;

export function compareCatalogDecimals(
	left: string,
	right: string,
): number | undefined {
	if (
		left.length > MAX_CATALOG_DECIMAL_LENGTH ||
		right.length > MAX_CATALOG_DECIMAL_LENGTH ||
		!CATALOG_DECIMAL.test(left) ||
		!CATALOG_DECIMAL.test(right)
	)
		return undefined;
	const [leftInteger = "", leftFraction = ""] = left.split(".");
	const [rightInteger = "", rightFraction = ""] = right.split(".");
	if (leftInteger.length !== rightInteger.length)
		return leftInteger.length < rightInteger.length ? -1 : 1;
	if (leftInteger !== rightInteger) return leftInteger < rightInteger ? -1 : 1;
	const length = Math.max(leftFraction.length, rightFraction.length);
	const leftPadded = leftFraction.padEnd(length, "0");
	const rightPadded = rightFraction.padEnd(length, "0");
	return leftPadded === rightPadded ? 0 : leftPadded < rightPadded ? -1 : 1;
}

export function classifyPriceQuality(cost: DeclaredCost): PriceQuality {
	if (cost.unit.length > MAX_PRICING_UNIT_LENGTH) return "unparseable";
	if (cost.pricingStatus === "unknown") return "unpriced";
	if (
		cost.pricingStatus !== undefined &&
		cost.pricingStatus !== "estimate" &&
		cost.pricingStatus !== "verified-zero"
	)
		return "unparseable";
	if (cost.sku.trim().length === 0 || isUnavailablePricingUnit(cost.unit))
		return "unpriced";
	const raw = cost.marginalPrice;
	if (raw.trim().length === 0) return "unpriced";

	if (raw.length > MAX_CATALOG_DECIMAL_LENGTH || !CATALOG_DECIMAL.test(raw))
		return "unparseable";
	const exactZero = !/[1-9]/u.test(raw);
	if (cost.pricingStatus === "verified-zero" && !exactZero)
		return "unparseable";

	if (exactZero && cost.pricingStatus !== "verified-zero") return "unpriced";
	return "priced";
}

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

	if (!COST_OBJECTIVES.has(input.objective))
		return { claimable: true, unpriced, unparseable, coverage };

	const reason: CostClaimReason | undefined =
		input.candidates.length === 0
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
