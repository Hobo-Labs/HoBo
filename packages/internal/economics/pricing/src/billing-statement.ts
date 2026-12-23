import type { JsonValue } from "@hobo/core/json";
import { parseBillingRecord as parseRecord } from "./_generated/cue/billing_record/parse.js";
import type {
	ApprovedQuote,
	BillingRecord,
	Pause,
	Window,
} from "./_generated/cue/billing_record/types.js";
import {
	amount,
	type BilledTotal,
	type BillingSubject,
	billingTerms,
	compareBilling,
	creditSteps,
	DEFAULT_VARIANCE_THRESHOLD_BPS,
	overlap,
	quotedAmounts,
	sumAmounts,
	type UnknownReason,
	type VarianceCause,
	type VarianceCode,
} from "./billing-comparison.js";
import { DECIMAL_ZERO, formatDecimal, subtractDecimal } from "./decimal.js";
import {
	type PlacementLine,
	type PlacementSection,
	placementMoney,
} from "./placement-statement.js";
import { utcMillis } from "./time-order.js";

const DAY = 86_400_000;

export type BillingStatementOptions = Readonly<{
	asOf: string;
	thresholdBps?: number;
}>;

export function parseBillingRecord(value: JsonValue): BillingRecord {
	return parseRecord(value);
}

function projectMonth(
	quote: ApprovedQuote,
	pauses: readonly Pause[],
	start: number,
) {
	const terms = billingTerms(quote, pauses);
	const length = terms.quoted.end - terms.quoted.start;
	const next = { start, end: start + length };
	const recurring = quote.resources.filter(({ once }) => !once);
	const running = sumAmounts(recurring.map((item) => amount(item.amount)));
	const stopped = sumAmounts(
		recurring.map(({ stoppedAmount }) => amount(stoppedAmount)),
	);
	const expected = sumAmounts(
		recurring.map((item) => quotedAmounts(item, next, terms).expected),
	);
	const stoppedTime = terms.pauses.reduce(
		(ms, pause) => ms + overlap(next, pause),
		0,
	);
	const steps = quote.credit && creditSteps(quote.credit, next, terms);
	const credit = steps?.available ?? DECIMAL_ZERO;
	return {
		days: length / DAY,
		beforeCredit: formatDecimal(terms.round(running)),
		credit: quote.credit
			? {
					id: quote.credit.id,
					applied: formatDecimal(terms.round(credit)),
					expires: quote.credit.expires,
					usedUp: steps?.remaining.coefficient === 0n,
				}
			: null,
		afterCredit: formatDecimal(terms.round(subtractDecimal(running, credit))),
		afterStop: formatDecimal(terms.round(stopped)),
		atRenewal: formatDecimal(
			terms.round(subtractDecimal(expected, steps?.payable ?? DECIMAL_ZERO)),
		),
		stoppedDays: Math.round(stoppedTime / DAY),
	} as const;
}

export type UnsettledItem = Readonly<{
	window: Window;
	currency: string | null;
	subject: BillingSubject | null;
	reason: UnknownReason | "period-open";
}>;

function unsettledTotals(
	window: Window,
	{ currency, comparison, lines }: BilledTotal,
): UnsettledItem[] {
	if (comparison.status === "compared") return [];
	const gaps = lines.flatMap(({ subject, comparison: line }) =>
		line.status === "unknown"
			? [{ window, currency, subject, reason: line.reason }]
			: [],
	);
	const shared =
		gaps.length === lines.length &&
		gaps.every(({ reason }) => reason === comparison.reason);
	return shared
		? [{ window, currency, subject: null, reason: comparison.reason }]
		: gaps;
}

export function billingStatement(
	record: BillingRecord,
	{
		asOf,
		thresholdBps = DEFAULT_VARIANCE_THRESHOLD_BPS,
	}: BillingStatementOptions,
) {
	const { quote, period } = record;
	const charges = record.charges ?? [];
	const pauses = record.pauses ?? [];
	const { windows } = compareBilling({
		asOf,
		period,
		quote,
		charges,
		pauses,
		thresholdBps,
	});
	const renews = utcMillis(period.end) > utcMillis(asOf);
	return {
		asOf,
		thresholdBps,
		currency: quote.currency,
		minorDigits: quote.minorDigits,
		projection: projectMonth(quote, pauses, utcMillis(period.end)),
		renewsAt: renews ? period.end : null,
		windows,
		unsettled: windows.flatMap(({ window, settled, totals }) => [
			...(settled
				? []
				: [
						{
							window,
							currency: null,
							subject: null,
							reason: "period-open",
						} as const,
					]),
			...totals.flatMap((total) => unsettledTotals(window, total)),
		]),
		modelUsage: record.modelUsage ?? null,
	} as const;
}
export type BillingStatement = ReturnType<typeof billingStatement>;

const CAUSES = {
	adjustment: "the provider adjusted an earlier charge",
	"app-stopped": "the app was stopped for part of this period",
	"billed-after-stop": "charged above the quote for days the app was stopped",
	"credit-expired": "the credit expired",
	"credit-not-applied": "the bill used less credit than the quote",
	"credit-not-in-quote": "a credit that was not in the quote",
	"credit-used-up": "the credit is used up",
	"late-invoice": "a late charge or credit for an earlier period",
	"larger-credit": "the bill used more credit than the quote",
	"not-in-quote": "not in the quote",
	"price-changed": "the price differs from the quote",
	rounding: "rounding",
	tax: "tax, which the quote left out",
	"unattributed-charge": "the bill does not name a resource",
	"usage-changed": "usage differs from the quote",
	"usage-or-price-changed":
		"usage or price differs from the quote; the bill does not say which",
} satisfies Record<VarianceCode, string>;

const GAPS = {
	"bill-has-gaps": "the bill does not cover every day",
	"charge-crosses-period": "a charge covers days outside this billing period",
	"currency-not-quoted": "billed in a currency the quote does not use",
	"missing-bill": "no bill has arrived",
	"not-billed-yet": "not billed yet",
	"overlapping-periods": "this billing period overlaps another one",
	"partial-bill": "the provider marked the bill as partial",
	"period-before-quote": "it includes days before the quote started",
	"period-open": "the billing period is still open, so amounts can change",
	"prior-charges-missing": "charges imported earlier are not in this bill",
} satisfies Record<UnsettledItem["reason"], string>;

function sentence(text: string) {
	return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function day(instant: string) {
	return instant.slice(0, 10);
}

function dates({ start, end }: Window) {
	return `${day(start)} to ${day(end)}`;
}

function subjectName({ kind, id }: BillingSubject) {
	if (kind === "total") return "Total";
	if (kind === "credit") return id ? `Credit ${id}` : "Unnamed credit";
	return id ?? "Unnamed charge";
}

type Money = (currency: string, value: string) => string;

function difference(value: string, currency: string, money: Money) {
	if (value === "0") return "the same as the quote";
	return value.startsWith("-")
		? `${money(currency, value.slice(1))} below the quote`
		: `${money(currency, value)} above the quote`;
}

function signed(
	{ amount: value }: VarianceCause,
	currency: string,
	money: Money,
) {
	return value.startsWith("-")
		? `-${money(currency, value.slice(1))}`
		: `+${money(currency, value)}`;
}

function comparisonText(
	{ currency, billed, comparison }: BilledTotal,
	statement: BillingStatement,
	money: Money,
) {
	const actual =
		billed === null ? "Unknown" : `${money(currency, billed)} billed`;
	if (comparison.status === "unknown")
		return `${actual}. No comparison: ${GAPS[comparison.reason]}.`;
	const { quoted, delta, material } = comparison;
	const threshold = material
		? `, more than the ${statement.thresholdBps / 100}% threshold`
		: "";
	return `${actual}, ${money(currency, quoted)} quoted for the same days, ${difference(delta, currency, money)}${threshold}`;
}

function actualLines(statement: BillingStatement, money: Money) {
	return statement.windows.flatMap(({ window, totals }) =>
		totals.flatMap((total): PlacementLine[] => [
			{
				label: `${dates(window)}, ${total.currency}`,
				value: comparisonText(total, statement, money),
			},
			...(total.comparison.status === "compared"
				? total.comparison.causes.map((cause) => ({
						label: `${subjectName(cause.subject)} ${signed(cause, total.currency, money)}`,
						value: CAUSES[cause.code],
					}))
				: []),
		]),
	);
}

function projectionLines(
	{ projection, currency }: BillingStatement,
	money: Money,
): PlacementLine[] {
	const { days, beforeCredit, credit, afterCredit, afterStop } = projection;
	return [
		{
			label: `Next ${days} days, app running, before credit`,
			value: money(currency, beforeCredit),
		},
		{
			label: "Credit that still applies",
			value: money(currency, credit?.applied ?? "0"),
		},
		{
			label: `Next ${days} days, app running, after credit`,
			value: money(currency, afterCredit),
		},
		{
			label: `Next ${days} days, app stopped`,
			value: money(currency, afterStop),
		},
		{
			label: "Basis",
			value: "The quote you approved, not your bills. Your bills can differ.",
		},
	];
}

function renewalLines(
	{ asOf, projection, currency, renewsAt }: BillingStatement,
	money: Money,
): PlacementLine[] {
	const { days, stoppedDays, credit, atRenewal, afterStop } = projection;
	const next = money(currency, atRenewal);
	const stopNote = stoppedDays
		? ` The app is stopped for ${stoppedDays} of the next ${days} days.`
		: "";
	const creditNote = credit
		? credit.usedUp
			? ` Credit ${credit.id} is used up by then.`
			: ` Credit ${credit.id} ${utcMillis(credit.expires) > utcMillis(asOf) ? "expires" : "expired"} ${day(credit.expires)}.`
		: "";
	return [
		{
			label: "Warning",
			value: renewsAt
				? `Hosting renews on ${day(renewsAt)} for an estimated ${next}.${stopNote}${creditNote}`
				: "The next renewal date is unknown because this billing period has ended.",
		},
		{
			label: "Stop",
			value: `Stopping the app still costs an estimated ${money(currency, afterStop)} for kept storage.`,
		},
		{ label: "Change", value: "Compare other hosting before you renew." },
		{
			label: "Automatic action",
			value: "None. This warning does not stop the app or change its host.",
		},
	];
}

export function billingSections(
	statement: BillingStatement,
): readonly PlacementSection[] {
	const money: Money = (currency, value) =>
		placementMoney(
			currency,
			currency === statement.currency ? statement.minorDigits : 0,
			value,
		);
	const { modelUsage, unsettled } = statement;
	return [
		{
			title: "Monthly projection",
			lines: projectionLines(statement, money),
		},
		{ title: "Actual charges to date", lines: actualLines(statement, money) },
		{
			title: "Not settled",
			lines: unsettled.length
				? unsettled.map(({ window, currency, subject, reason }) => ({
						label: [
							dates(window),
							...(currency ? [currency] : []),
							...(subject ? [subjectName(subject)] : []),
						].join(", "),
						value:
							reason === "period-open"
								? sentence(GAPS[reason])
								: `Unknown: ${GAPS[reason]}`,
					}))
				: [{ label: "Items", value: "None" }],
		},
		{ title: "Renewal", lines: renewalLines(statement, money) },
		{
			title: "AI model, billed separately",
			lines: [
				{
					label: modelUsage?.name ?? "Model usage",
					value: modelUsage
						? `Unknown here. See ${modelUsage.url}`
						: "Unknown here. Check your model provider.",
				},
			],
		},
	];
}
