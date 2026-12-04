import {
	compareDecimal,
	type Decimal,
	formatDecimal,
	parseDecimal,
} from "@hobo/pricing";

import { isJsonString } from "./json.js";
import type { BillingPolicy, RejectionReason } from "./types.js";

export interface BillingAuthorizationInput {
	readonly quoteIncrementalDecimal: string;
	readonly billing: BillingPolicy;
}

export interface BillingAuthorizationResult {
	readonly ok: boolean;
	readonly reasons: RejectionReason[];
	readonly authorizedUsd: string;
}

// BillingPolicy stores numeric USD caps. Expand their shortest decimal strings,
// including exponent notation, before comparing a potentially more precise quote.
function withinLimit(quote: Decimal, limit: number): boolean {
	if (!Number.isFinite(limit) || limit < 0) return false;
	const [mantissa = "", exponent = "0"] = String(limit).split("e");
	const parsed = parseDecimal(mantissa);
	if (!parsed) return false;
	const scale = parsed.scale - Number(exponent);
	const cap =
		scale < 0
			? { coefficient: parsed.coefficient * 10n ** BigInt(-scale), scale: 0 }
			: { coefficient: parsed.coefficient, scale };
	return compareDecimal(quote, cap) <= 0;
}

export function authorizeBillingSpend(
	input: BillingAuthorizationInput,
): BillingAuthorizationResult {
	const quote = isJsonString(input.quoteIncrementalDecimal)
		? parseDecimal(input.quoteIncrementalDecimal)
		: undefined;
	if (!quote || quote.coefficient < 0n) {
		return {
			ok: false,
			reasons: [
				{
					plane: "billing",
					code: "spend-estimate-invalid",
					message: "quote must contain a non-negative incremental USD decimal",
				},
			],
			authorizedUsd: "0",
		};
	}
	const reasons: RejectionReason[] = [];
	const { billing } = input;
	if (!billing.spendCapUnlimited && !withinLimit(quote, billing.spendCapUsd)) {
		reasons.push({
			plane: "billing",
			code: "spend-cap-exceeded",
			message: `quoted ${input.quoteIncrementalDecimal} USD exceeds per-resolution cap ${billing.spendCapUsd} USD`,
		});
	}
	if (!billing.budgetUnlimited && !withinLimit(quote, billing.budgetUsd)) {
		reasons.push({
			plane: "billing",
			code: "budget-exceeded",
			message: `quoted ${input.quoteIncrementalDecimal} USD exceeds remaining budget ${billing.budgetUsd} USD`,
		});
	}
	return {
		ok: reasons.length === 0,
		reasons,
		authorizedUsd: reasons.length === 0 ? formatDecimal(quote) : "0",
	};
}
