/**
 * Runner financial models, compiled for the `@hobo/pricing` quote engine.
 *
 * The fleet never multiplies a rate by a duration itself. A model becomes a
 * catalog product with a rate card (usage per runner minute, the plan fee as
 * a fixed monthly charge) and an allowance grant for the included minutes;
 * the member's commercial state says whether the account exists and how much
 * of the allowance is left. The engine rates the month with and without the
 * job, and the difference is what the job really costs: nothing while free
 * minutes remain, the whole plan fee if taking the job means opening the
 * account.
 */

import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	catalogHashOf,
	FinancialStateViewSchema,
	PricingCatalogSchema,
	parseDecimal,
	type QuoteScenario,
	QuoteScenarioSchema,
	stateHashOf,
} from "@hobo/pricing";
import { ciUsageAtOrBefore, shiftCiUsageInstant } from "../usage-time.js";
import type { RunnerFinancialModel } from "./models.js";

const RUNNER_MINUTE = "runner-minute";
/** Fixed-charge quantity: 1 while the plan is paid for, 0 before it is opened. */
const PLAN = "plan";
const USD = "USD";

/** Whole microdollars, rounded up: a bound must never understate a charge. */
export function usdToMicrosCeil(decimal: string): number | undefined {
	const parsed = parseDecimal(decimal);
	if (parsed === undefined || parsed.coefficient < 0n) return undefined;
	const denominator = 10n ** BigInt(parsed.scale);
	const micros =
		(parsed.coefficient * 1_000_000n + denominator - 1n) / denominator;
	return micros <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(micros) : undefined;
}

const MINUTE_METER = {
	dimension: RUNNER_MINUTE,
	unit: "minute",
	aggregation: "sum",
} as const;
/** Each job is rounded up to a whole minute before it is rated. */
const WHOLE_MINUTE_CEILING = {
	scope: "event",
	multiple: "1",
	mode: "ceil",
} as const;

/** What is known about one member's account when a job is priced. */
export type RunnerCommercialState = Readonly<{
	/** The provider account exists and its plan fee is already being paid. */
	subscribed: boolean;
	/**
	 * Included minutes left this billing month. Absent means the full monthly
	 * grant; a provider whose usage has been observed supplies the remainder.
	 */
	allowanceRemainingMinutes?: string;
}>;

export type RunnerQuoteRequest = Readonly<{
	model: RunnerFinancialModel;
	state: RunnerCommercialState;
	tenantId: string;
	/** Reserved runner minutes, startup included. */
	minutes: number;
	/** Authoritative current time, RFC 3339 UTC. */
	at: string;
}>;

function monthStart(at: string): string {
	const date = new Date(at);
	return new Date(
		Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
	).toISOString();
}

function nextMonthStart(at: string): string {
	const date = new Date(at);
	return new Date(
		Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
	).toISOString();
}

function compact(iso: string): string {
	return iso.replace(".000Z", "Z");
}

/** Judge the complete reservation before translating it to the billing clock. */
export function runnerEvidenceCovers(
	model: RunnerFinancialModel,
	at: string,
	minutes: number,
): boolean {
	return (
		ciUsageAtOrBefore(model.evidence.observedAt, at) &&
		ciUsageAtOrBefore(at, model.evidence.validUntil, minutes * 60_000)
	);
}

/**
 * The scenario the dispatcher rates for one job on one member. Throws only on
 * a malformed request; an unpriceable member is the engine's rejection.
 */
export function runnerQuoteScenario(
	request: RunnerQuoteRequest,
): QuoteScenario {
	const { model, state } = request;
	const nativeAt = request.at;
	if (!Number.isFinite(Date.parse(nativeAt)))
		throw new TypeError("runner quote requires an authoritative current time");
	if (!Number.isSafeInteger(request.minutes) || request.minutes < 1)
		throw new TypeError("runner quote requires whole positive minutes");
	// The pricing engine rates whole milliseconds. Only project timestamps that
	// have already proved this precise observation covers the entire native job.
	// Keeping the original coordinates otherwise preserves the engine's refusal.
	const covered = runnerEvidenceCovers(model, nativeAt, request.minutes);
	const billingInstant = (value: string) =>
		covered ? compact(new Date(Date.parse(value)).toISOString()) : value;
	const at = billingInstant(nativeAt);
	const observedAt = billingInstant(model.evidence.observedAt);
	const validUntil = billingInstant(model.evidence.validUntil);
	const evidenceHash = `sha256:${createHash("sha256")
		.update(
			JSON.stringify([
				model.evidence.source,
				shiftCiUsageInstant(model.evidence.observedAt, 0),
				shiftCiUsageInstant(model.evidence.validUntil, 0),
			]),
		)
		.digest("hex")}`;
	const periodStart = compact(monthStart(at));
	const periodEnd = compact(nextMonthStart(at));
	const interval = {
		start: observedAt,
		end: validUntil,
	};
	const evidence = {
		source: model.evidence.source,
		observedAt,
		validFrom: observedAt,
		validUntil,
		evidenceHash,
	};
	const rateCardId = `${model.id}-rates`;
	const scope = {
		productIds: [model.id],
		rateCardIds: [rateCardId],
		chargeIds: ["usage"],
		dimensions: [RUNNER_MINUTE],
	};
	const allowanceId = `${model.id}-included-minutes`;
	const allowance =
		model.monthlyFreeMinutes === undefined
			? undefined
			: {
					id: allowanceId,
					tenantId: request.tenantId,
					included: { decimal: model.monthlyFreeMinutes, unit: "minute" },
					scope,
					recurrence: { interval: "monthly" },
					effective: { start: periodStart, end: periodEnd },
					rollover: { max: "0", reset: true },
					exhaustion: "overage",
					evidence,
				};
	const catalog = create(PricingCatalogSchema, {
		schema: "hobo.pricing.catalog/v1",
		products: [
			{
				id: model.id,
				providerId: model.provider,
				meters: [
					model.billing === "per-minute-ceil"
						? { ...MINUTE_METER, rounding: WHOLE_MINUTE_CEILING }
						: MINUTE_METER,
				],
			},
		],
		rateCards: [
			{
				id: rateCardId,
				version: observedAt.slice(0, 10),
				currency: USD,
				effective: interval,
				charges: [
					...(model.monthlyFeeUsd === undefined
						? []
						: [
								{
									base: {
										id: "plan",
										invoiceBehavior: "itemized",
									},
									variant: {
										case: "fixed" as const,
										value: {
											cadence: "monthly",
											timing: "advance",
											amount: { decimal: model.monthlyFeeUsd, currency: USD },
											quantityDimension: PLAN,
											proration: "none",
										},
									},
								},
							]),
					{
						base: {
							id: "usage",
							invoiceBehavior: "itemized",
						},
						variant: {
							case: "usage",
							value: {
								dimension: RUNNER_MINUTE,
								timing: "arrears",
								price: {
									case: "perUnit",
									value: { decimal: model.usdPerMinute, currency: USD },
								},
							},
						},
					},
				],
			},
		],
		allowances: allowance === undefined ? [] : [allowance],
	});
	catalog.catalogHash = catalogHashOf(catalog);
	const financialState = create(FinancialStateViewSchema, {
		schema: "hobo.pricing/v1",
		view: "commercial-state",
		tenantId: request.tenantId,
		seq: 1n,
		asOf: at,
		agreements: [
			{
				id: model.id,
				tenantId: request.tenantId,
				providerAccountRef: model.id,
				productId: model.id,
				rateSchedule: [{ rateCardId, effective: interval }],
				// The rate schedule is always ratable. Whether the plan is being paid
				// for is its quantity, so opening it shows up as incremental cost.
				status: "active",
				term: interval,
				billingPeriod: {
					interval: "monthly",
					anchor: periodStart,
					timeZone: "UTC",
				},
				quantities: { [PLAN]: state.subscribed ? "1" : "0" },
				cancellation: {
					refund: "none",
					fee: { decimal: "0", currency: USD },
				},
				evidence,
			},
		],
		allowances:
			allowance === undefined
				? []
				: [
						{
							grant: allowance,
							remaining: {
								decimal:
									state.allowanceRemainingMinutes ?? allowance.included.decimal,
								unit: "minute",
							},
							used: { decimal: "0", unit: "minute" },
						},
					],
		completeness: "complete",
		observations: [
			{
				source: model.evidence.source,
				observedAt,
				validUntil,
				detail: model.evidence.note,
			},
		],
	});
	financialState.stateHash = stateHashOf(financialState);
	// Rate the job in the UTC month it lands in. When the provider fails to
	// cover the reservation, let the pricing engine reject its full duration.
	const horizon = covered
		? Math.min(Date.parse(periodEnd) - 1, Date.parse(validUntil))
		: Date.parse(at) + request.minutes * 60_000;
	return create(QuoteScenarioSchema, {
		action: "dispatch",
		at,
		horizon: compact(new Date(horizon).toISOString()),
		pricingCatalogHash: catalog.catalogHash,
		catalog,
		state: financialState,
		candidate: [
			{
				productRef: model.id,
				agreementRef: model.id,
				direction: "add",
				quantities: state.subscribed ? {} : { [PLAN]: "1" },
				usage: [
					{
						dimension: RUNNER_MINUTE,
						quantity: { decimal: String(request.minutes), unit: "minute" },
						observedAt: at,
					},
				],
			},
		],
		options: {
			amortization: "provider-actual",
			allocationConvention: "marginal-consume",
		},
	});
}
