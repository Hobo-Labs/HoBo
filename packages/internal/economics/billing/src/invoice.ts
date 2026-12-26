import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	addDecimal,
	compareDecimal,
	DECIMAL_ZERO,
	type Decimal,
	decimalFromBigInt,
	formatDecimal,
	maxDecimal,
	multiplyDecimal,
	parseDecimal,
	roundDecimalToMultiple,
	subtractDecimal,
} from "@hobo/economics-calculator";
import { parseInvoice } from "./_generated/cue/billing/parse.js";
import type {
	Invoice,
	InvoiceLine,
	Plan,
	PlanMeter,
	ProviderCostBook,
} from "./_generated/cue/billing/types.js";
import { BillingDeniedError, type ProviderCostExpectation } from "./types.js";

const ONE = decimalFromBigInt(1n);
const BASIS_POINT: Decimal = { coefficient: 1n, scale: 4 };

export interface PeriodUsage {
	readonly periodId: string;
	readonly eventType: string;
	readonly unit: string;
	readonly priorQuantity: string;
	readonly totalQuantity: string;
}

export function onlyAddsMeters(current: Plan, next: Plan): boolean {
	return (
		current.planId === next.planId &&
		isDeepStrictEqual(
			{ ...current, revision: next.revision },
			{
				...next,
				meters: next.meters.filter((meter) => meterFor(current, meter)),
			},
		)
	);
}

export function decimal(value: string): Decimal {
	const parsed = parseDecimal(value);
	if (!parsed) throw new Error("stored billing quantity is invalid");
	return parsed;
}

export function minorUnits(value: Decimal): number {
	const rounded = roundDecimalToMultiple(value, ONE, "half-up");
	const units = Number(rounded?.coefficient);
	if (!Number.isSafeInteger(units))
		throw new RangeError("billing amount exceeds the supported range");
	return units;
}

function basisPoints(amount: number, points: number): number {
	return minorUnits(
		multiplyDecimal(
			decimalFromBigInt(BigInt(amount) * BigInt(points)),
			BASIS_POINT,
		),
	);
}

export function meterFor(
	plan: Plan,
	usage: { readonly eventType: string; readonly unit: string },
): PlanMeter | undefined {
	return plan.meters.find(
		(meter) => meter.eventType === usage.eventType && meter.unit === usage.unit,
	);
}

function meterPrice(meter: PlanMeter, quantity: Decimal): number {
	const billable = maxDecimal(
		subtractDecimal(quantity, decimal(meter.includedQuantity)),
		DECIMAL_ZERO,
	);
	return minorUnits(multiplyDecimal(billable, decimal(meter.unitPriceMinor)));
}

function periodLines(
	plan: Plan,
	periodId: string,
	usage: readonly PeriodUsage[],
	withBaseFee: boolean,
): readonly InvoiceLine[] {
	const lines: InvoiceLine[] = [];
	const once = { quantity: "1", unit: "period", occurrencePeriod: periodId };
	if (withBaseFee && plan.baseFeeMinor > 0)
		lines.push({
			...once,
			kind: "base-fee",
			category: "Plan",
			amountMinor: plan.baseFeeMinor,
		});
	const unpriced: string[] = [];
	for (const row of usage) {
		const meter = meterFor(plan, row);
		if (!meter) {
			unpriced.push(`${row.eventType} (${row.unit})`);
			continue;
		}
		const prior = decimal(row.priorQuantity);
		const total = decimal(row.totalQuantity);
		lines.push({
			kind: "usage",
			category: meter.category,
			quantity: formatDecimal(subtractDecimal(total, prior)),
			unit: row.unit,
			occurrencePeriod: periodId,
			amountMinor: meterPrice(meter, total) - meterPrice(meter, prior),
		});
	}
	if (unpriced.length > 0)
		throw new BillingDeniedError(
			"unpriced-usage",
			`plan ${plan.planId} revision ${plan.revision} has no meter for usage in ${periodId}: ${unpriced.join(", ")}`,
		);
	const subtotal = lines.reduce((sum, line) => sum + line.amountMinor, 0);
	const discount = basisPoints(subtotal, plan.discountBasisPoints);
	if (discount > 0)
		lines.push({
			...once,
			kind: "discount",
			category: "Discount",
			amountMinor: -discount,
		});
	const platformFee = basisPoints(
		subtotal - discount,
		plan.platformFeeBasisPoints,
	);
	if (platformFee > 0)
		lines.push({
			...once,
			kind: "platform-fee",
			category: "Platform fee",
			amountMinor: platformFee,
		});
	return lines;
}

export function buildInvoice(input: {
	readonly tenantId: string;
	readonly periodId: string;
	readonly currency: string;
	readonly closedAt: string;
	readonly usage: readonly PeriodUsage[];
	readonly planAt: (periodId: string) => Plan | undefined;
}): Invoice {
	const usageByPeriod = new Map<string, PeriodUsage[]>();
	for (const row of input.usage)
		usageByPeriod.set(row.periodId, [
			...(usageByPeriod.get(row.periodId) ?? []),
			row,
		]);
	const currentPlan = input.planAt(input.periodId);
	if (currentPlan && !usageByPeriod.has(input.periodId))
		usageByPeriod.set(input.periodId, []);
	const lines: InvoiceLine[] = [];
	for (const [periodId, usage] of [...usageByPeriod].sort(([a], [b]) =>
		a < b ? -1 : 1,
	)) {
		const plan = input.planAt(periodId);
		if (!plan)
			throw new Error(`usage in ${periodId} was billed without a plan`);
		lines.push(
			...periodLines(plan, periodId, usage, periodId === input.periodId),
		);
	}
	const digest = createHash("sha256")
		.update(JSON.stringify([input.tenantId, input.periodId]))
		.digest("hex");
	return parseInvoice({
		invoiceId: `inv_${digest.slice(0, 32)}`,
		tenantId: input.tenantId,
		periodId: input.periodId,
		currency: input.currency,
		lines,
		totalMinor: lines.reduce((sum, line) => sum + line.amountMinor, 0),
		closedAt: input.closedAt,
	});
}

export function expectedCosts(
	usage: readonly {
		readonly eventType: string;
		readonly unit: string;
		readonly quantity: string;
	}[],
	costBook: ProviderCostBook,
): ProviderCostExpectation {
	const costs = new Map<string, Decimal>();
	const uncosted: { eventType: string; unit: string }[] = [];
	for (const row of usage) {
		const rates = costBook.rates.filter(
			(rate) => rate.eventType === row.eventType && rate.unit === row.unit,
		);
		if (rates.length === 0)
			uncosted.push({ eventType: row.eventType, unit: row.unit });
		for (const rate of rates)
			costs.set(
				rate.resource,
				addDecimal(
					costs.get(rate.resource) ?? DECIMAL_ZERO,
					multiplyDecimal(decimal(row.quantity), decimal(rate.unitCostMinor)),
				),
			);
	}
	return {
		currency: costBook.currency,
		estimated: [...costs].map(([resource, cost]) => ({
			resource,
			minorUnits: minorUnits(cost),
		})),
		uncosted,
	};
}

export function exceeds(
	used: string,
	reserved: string,
	requested: string,
	limit: string,
): boolean {
	const total = addDecimal(
		addDecimal(decimal(used), decimal(reserved)),
		decimal(requested),
	);
	return compareDecimal(total, decimal(limit)) > 0;
}
