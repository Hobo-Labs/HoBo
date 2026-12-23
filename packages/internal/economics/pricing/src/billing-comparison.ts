import { collectUnique } from "@hobo/core/collect-unique";
import type {
	ApprovedQuote,
	FocusBillingRow,
	Pause,
	QuotedCredit,
	QuotedResource,
	Window,
} from "./_generated/cue/billing_record/types.js";
import {
	addDecimal,
	compareDecimal,
	DECIMAL_ZERO,
	type Decimal,
	decimalFromBigInt,
	divideDecimal,
	formatDecimal,
	minDecimal,
	multiplyDecimal,
	negateDecimal,
	parseDecimal,
	roundDecimalToMultiple,
	subtractDecimal,
} from "./decimal.js";
import { utcMillis } from "./time-order.js";

export const DEFAULT_VARIANCE_THRESHOLD_BPS = 1_000;

export type VarianceCode =
	| "adjustment"
	| "app-stopped"
	| "billed-after-stop"
	| "credit-expired"
	| "credit-not-applied"
	| "credit-not-in-quote"
	| "credit-used-up"
	| "late-invoice"
	| "larger-credit"
	| "not-in-quote"
	| "price-changed"
	| "rounding"
	| "tax"
	| "unattributed-charge"
	| "usage-changed"
	| "usage-or-price-changed";

export type BillingSubject = Readonly<{
	kind: "resource" | "credit" | "total";
	id: string | null;
}>;

export type VarianceCause = Readonly<{
	code: VarianceCode;
	subject: BillingSubject;
	amount: string;
}>;

export type UnknownReason =
	| "bill-has-gaps"
	| "charge-crosses-period"
	| "currency-not-quoted"
	| "missing-bill"
	| "not-billed-yet"
	| "overlapping-periods"
	| "partial-bill"
	| "period-before-quote"
	| "prior-charges-missing";

export type BillingComparison =
	| Readonly<{ status: "unknown"; reason: UnknownReason }>
	| Readonly<{
			status: "compared";
			quoted: string;
			delta: string;
			material: boolean;
			causes: readonly VarianceCause[];
	  }>;

export type BilledGroup = Readonly<{
	resource: string | null;
	creditId: string | null;
	currency: string;
	billed: string;
	chargeIds: readonly string[];
}>;

export type BillingLine = Readonly<{
	subject: BillingSubject;
	billed: string | null;
	comparison: BillingComparison;
}>;

export type BilledTotal = Readonly<{
	currency: string;
	billed: string | null;
	comparison: BillingComparison;
	lines: readonly BillingLine[];
	groups: readonly BilledGroup[];
}>;

export type WindowComparison = Readonly<{
	window: Window;
	settled: boolean;
	partialChargeIds: readonly string[];
	totals: readonly BilledTotal[];
}>;

export type BillingComparisonInput = Readonly<{
	asOf: string;
	period: Window;
	quote: ApprovedQuote;
	charges: readonly FocusBillingRow[];
	pauses: readonly Pause[] | undefined;
	knownChargeIds?: ReadonlySet<string> | undefined;
	thresholdBps: number | undefined;
}>;

type Span = Readonly<{ start: number; end: number }>;
type BilledWindow = Span &
	Readonly<{
		window: Window;
		rows: FocusBillingRow[];
		knownIds: Set<string>;
		partialIds: Set<string>;
	}>;
type Terms = Readonly<{
	quote: ApprovedQuote;
	quoted: Span;
	pauses: readonly Span[];
	thresholdBps: number;
	round: (value: Decimal) => Decimal;
}>;
type Cause = Readonly<{
	code: VarianceCode;
	subject: BillingSubject;
	amount: Decimal;
}>;
type Priced = Readonly<{
	status: "priced";
	quoted: Decimal;
	billed: Decimal;
	causes: readonly Cause[];
}>;
type Unknown = Extract<BillingComparison, { status: "unknown" }>;
type Line = Readonly<{
	subject: BillingSubject;
	billed: Decimal | null;
	result: Priced | Unknown;
}>;

export class DuplicateChargeError extends RangeError {}

const DAY = 86_400_000;

function unknown(reason: UnknownReason): Unknown {
	return { status: "unknown", reason };
}

export function parseBilledAmount(value: string): Decimal | undefined {
	return parseDecimal(value.replace(/^-(?=0(\.0+)?$)/u, ""));
}

export function amount(value: string): Decimal {
	const parsed = parseBilledAmount(value);
	if (!parsed) throw new RangeError(`Invalid amount ${value}`);
	return parsed;
}

export function sumAmounts(values: readonly Decimal[]): Decimal {
	return values.reduce(addDecimal, DECIMAL_ZERO);
}

function magnitude(value: Decimal) {
	return value.coefficient < 0n ? negateDecimal(value) : value;
}

export function minorUnitRounding(minorDigits: number) {
	const unit = { coefficient: 1n, scale: minorDigits };
	return (value: Decimal) => {
		const rounded = roundDecimalToMultiple(magnitude(value), unit, "half-up");
		if (!rounded) throw new RangeError("Invalid minor unit");
		return value.coefficient < 0n ? negateDecimal(rounded) : rounded;
	};
}

function portion(value: Decimal, part: Decimal, whole: Decimal) {
	const result = divideDecimal(multiplyDecimal(value, part), whole);
	if (!result) throw new RangeError("Cannot scale by an empty amount");
	return result;
}

function span({ start, end }: Window, subject: string): Span {
	const result = { start: utcMillis(start), end: utcMillis(end) };
	if (result.end <= result.start)
		throw new RangeError(`${subject} must end after it starts`);
	return result;
}

export function overlap(left: Span, right: Span) {
	return Math.max(
		0,
		Math.min(left.end, right.end) - Math.max(left.start, right.start),
	);
}

function grouped<Item>(items: readonly Item[], key: (item: Item) => string) {
	const groups = new Map<string, Item[]>();
	for (const item of items) {
		const group = groups.get(key(item));
		if (group) group.push(item);
		else groups.set(key(item), [item]);
	}
	return groups;
}

function requireDisjoint<Item extends Span>(
	spans: readonly Item[],
	subject: string,
) {
	const ordered = [...spans].sort((left, right) => left.start - right.start);
	for (const [index, next] of ordered.entries()) {
		const previous = ordered[index - 1];
		if (previous && next.start < previous.end)
			throw new RangeError(`${subject} must not overlap`);
	}
	return ordered;
}

function requireUnique(ids: readonly string[], subject: string) {
	const collected = collectUnique(
		ids,
		(id) => id,
		() => false,
	);
	if (collected.kind === "conflict")
		throw new RangeError(
			`${subject} lists ${String(collected.error.key)} more than once`,
		);
}

function pauseSpans(pauses: readonly Pause[]) {
	return requireDisjoint(
		pauses.map(({ from, until }) =>
			until === undefined
				? { start: utcMillis(from), end: Number.POSITIVE_INFINITY }
				: span({ start: from, end: until }, "A pause"),
		),
		"Pauses",
	);
}

export function billingTerms(
	quote: ApprovedQuote,
	pauses: readonly Pause[],
	thresholdBps = DEFAULT_VARIANCE_THRESHOLD_BPS,
): Terms {
	if (
		!Number.isInteger(thresholdBps) ||
		thresholdBps < 0 ||
		thresholdBps > 10_000
	)
		throw new RangeError("The variance threshold must be 0 to 10000 bps");
	requireUnique(
		quote.resources.map(({ resource }) => resource),
		"The quote",
	);
	if (
		quote.credit &&
		compareDecimal(amount(quote.credit.applied), amount(quote.credit.granted)) >
			0
	)
		throw new RangeError("The quote applies more credit than was granted");
	for (const { resource, quantity, unit } of quote.resources)
		if ((quantity === undefined) !== (unit === undefined))
			throw new RangeError(`${resource} needs both a quantity and a unit`);
	return {
		quote,
		quoted: span(quote.window, "The quote"),
		pauses: pauseSpans(pauses),
		thresholdBps,
		round: minorUnitRounding(quote.minorDigits),
	};
}

const BILLED_FIELDS = [
	"agreementId",
	"chargeId",
	"resourceId",
	"creditId",
	"billingPeriodStart",
	"billingPeriodEnd",
	"chargePeriodStart",
	"chargePeriodEnd",
	"category",
	"consumedQuantity",
	"consumedUnit",
	"billedCostDecimal",
	"effectiveCostDecimal",
	"currency",
] as const satisfies readonly (keyof FocusBillingRow)[];

function billsTheSame(left: FocusBillingRow, right: FocusBillingRow) {
	return BILLED_FIELDS.every((field) => left[field] === right[field]);
}

function validateCharge(row: FocusBillingRow) {
	span(
		{ start: row.chargePeriodStart, end: row.chargePeriodEnd },
		`Charge ${row.providerChargeId}`,
	);
	if ((row.consumedQuantity === undefined) !== (row.consumedUnit === undefined))
		throw new RangeError(
			`Charge ${row.providerChargeId} needs both a quantity and a unit`,
		);
	if (row.creditId !== undefined && row.category !== "credit")
		throw new RangeError(
			`Charge ${row.providerChargeId} names a credit but is not a credit`,
		);
}

function billingOrder(left: FocusBillingRow, right: FocusBillingRow) {
	const [first, second] = [left, right].map((row) =>
		JSON.stringify([row.providerChargeId, row.completeness]),
	);
	if (first === second || first === undefined || second === undefined) return 0;
	return first < second ? -1 : 1;
}

function unbilledPeriods(requested: Window, billed: readonly BilledWindow[]) {
	const gaps: Window[] = [];
	let { start } = requested;
	for (const { window } of billed) {
		if (utcMillis(window.end) <= utcMillis(start)) continue;
		if (utcMillis(window.start) >= utcMillis(requested.end)) break;
		gaps.push({ start, end: window.start });
		start = window.end;
	}
	if (start === requested.start) return [requested];
	gaps.push({ start, end: requested.end });
	return gaps.filter((gap) => utcMillis(gap.end) - utcMillis(gap.start) >= DAY);
}

function byStart(left: Span, right: Span) {
	return left.start - right.start || left.end - right.end;
}

function collectWindows(input: BillingComparisonInput) {
	const windows = new Map<string, BilledWindow>();
	const at = (window: Window) => {
		const bounds = span(window, "A billing period");
		const key = `${bounds.start}:${bounds.end}`;
		const entry = windows.get(key) ?? {
			...bounds,
			window,
			rows: [],
			knownIds: new Set<string>(),
			partialIds: new Set<string>(),
		};
		windows.set(key, entry);
		return entry;
	};
	const seen = new Map<string, FocusBillingRow>();
	const suppressedChargeIds: string[] = [];
	for (const row of [...input.charges].sort(billingOrder)) {
		validateCharge(row);
		const id = row.providerChargeId;
		const window = at({
			start: row.billingPeriodStart,
			end: row.billingPeriodEnd,
		});
		const earlier = seen.get(id);
		if (earlier && !billsTheSame(earlier, row))
			throw new DuplicateChargeError(
				`provider charge ${id} appears twice with different contents`,
			);
		const known = input.knownChargeIds?.has(id) === true;
		if (row.completeness === "partial" && earlier?.completeness !== "complete")
			window.partialIds.add(id);
		if (known) window.knownIds.add(id);
		if (earlier || known) suppressedChargeIds.push(id);
		else window.rows.push(row);
		seen.set(id, row);
	}
	span(input.period, "A billing period");
	const billed = [...windows.values()].sort(byStart);
	for (const gap of unbilledPeriods(input.period, billed)) at(gap);
	const ordered = [...windows.values()].sort(byStart);
	return {
		windows: ordered,
		suppressedChargeIds,
		newCharges: ordered
			.flatMap(({ rows }) => rows)
			.filter(({ completeness }) => completeness === "complete"),
	};
}

function total(rows: readonly FocusBillingRow[]) {
	return sumAmounts(
		rows.map(({ billedCostDecimal }) => amount(billedCostDecimal)),
	);
}

function isLate(row: FocusBillingRow, window: BilledWindow) {
	return utcMillis(row.chargePeriodEnd) <= window.start;
}

function chargeKind(row: FocusBillingRow, window: BilledWindow) {
	if (row.category === "adjustment" || row.category === "tax")
		return row.category;
	return isLate(row, window) ? "late-invoice" : "regular";
}

function regularCharges(
	rows: readonly FocusBillingRow[],
	window: BilledWindow,
) {
	return rows.filter((row) => chargeKind(row, window) === "regular");
}

function billedThrough(rows: readonly FocusBillingRow[]) {
	return rows
		.map((row) => utcMillis(row.chargePeriodEnd))
		.reduce((latest, end) => Math.max(latest, end), 0);
}

function comparedSpan(
	window: BilledWindow,
	rows: readonly FocusBillingRow[],
	terms: Terms,
	settled: boolean,
): Span {
	const own = regularCharges(rows, window);
	const through = billedThrough(
		own.length ? own : regularCharges(window.rows, window),
	);
	return {
		start: Math.max(window.start, terms.quoted.start),
		end: settled ? window.end : Math.min(window.end, through),
	};
}

function hasGap(
	item: QuotedResource,
	rows: readonly FocusBillingRow[],
	covered: Span,
	terms: Terms,
) {
	const free = amount(item.stoppedAmount).coefficient === 0n;
	const accounted = [
		...(free ? terms.pauses : []),
		...rows.map((row) => ({
			start: utcMillis(row.chargePeriodStart),
			end: utcMillis(row.chargePeriodEnd),
		})),
		{ start: covered.end, end: covered.end },
	].sort((left, right) => left.start - right.start);
	let through = covered.start;
	for (const { start, end } of accounted) {
		if (start - through >= DAY) return true;
		through = Math.max(through, end);
	}
	return false;
}

function millis(value: number) {
	return decimalFromBigInt(BigInt(value));
}

export function quotedAmounts(
	item: QuotedResource,
	covered: Span,
	terms: Terms,
) {
	const { quoted, pauses } = terms;
	const full = amount(item.amount);
	if (item.once) {
		const due = covered.start <= quoted.start && quoted.start < covered.end;
		const value = due ? full : DECIMAL_ZERO;
		return { quoted: value, expected: value, whileStopped: value };
	}
	const length = millis(quoted.end - quoted.start);
	const covers = Math.max(0, covered.end - covered.start);
	const stopped = pauses.reduce((ms, pause) => ms + overlap(covered, pause), 0);
	const whileStopped = portion(
		amount(item.stoppedAmount),
		millis(stopped),
		length,
	);
	return {
		quoted: portion(full, millis(covers), length),
		expected: addDecimal(
			portion(full, millis(covers - stopped), length),
			whileStopped,
		),
		whileStopped,
	};
}

type CoveredBy = (item: QuotedResource) => Span;

function recurringCost(limits: Span, terms: Terms, coveredBy: CoveredBy) {
	const amounts = terms.quote.resources
		.filter(({ once }) => !once)
		.map((item) => {
			const { start, end } = coveredBy(item);
			return quotedAmounts(
				item,
				{
					start: Math.max(start, limits.start),
					end: Math.min(end, limits.end),
				},
				terms,
			);
		});
	return {
		running: sumAmounts(amounts.map(({ quoted }) => quoted)),
		expected: sumAmounts(amounts.map(({ expected }) => expected)),
	};
}

export function creditSteps(
	credit: QuotedCredit,
	covered: Span,
	terms: Terms,
	coveredBy: CoveredBy = () => covered,
) {
	const starts = credit.starts ? utcMillis(credit.starts) : terms.quoted.start;
	const expires = utcMillis(credit.expires);
	const eligible = ({ start, end }: Span) => ({
		start: Math.max(start, starts),
		end: Math.min(end, expires),
	});
	const length = millis(terms.quoted.end - terms.quoted.start);
	const covers = millis(Math.max(0, covered.end - covered.start));
	const applied = amount(credit.applied);
	const longer = compareDecimal(covers, length) > 0;
	const beginsLater =
		starts > terms.quoted.start && covered.start >= terms.quoted.end;
	const quoted = [
		amount(credit.granted),
		...(beginsLater
			? []
			: [longer ? portion(applied, covers, length) : applied]),
		recurringCost(
			{
				start: Math.max(covered.start, starts),
				end: Number.POSITIVE_INFINITY,
			},
			terms,
			coveredBy,
		).running,
	].reduce(minDecimal);
	const during = recurringCost(
		eligible({ ...covered, end: Number.POSITIVE_INFINITY }),
		terms,
		coveredBy,
	);
	const earlier = { start: terms.quoted.start, end: covered.start };
	const before = recurringCost(
		eligible(earlier),
		terms,
		() => earlier,
	).expected;
	const granted = amount(credit.granted);
	const remaining = subtractDecimal(granted, minDecimal(granted, before));
	const unexpired = minDecimal(quoted, during.running);
	const unspent = minDecimal(unexpired, remaining);
	return {
		quoted,
		unexpired,
		unspent,
		due: minDecimal(unspent, during.expected),
		available: minDecimal(remaining, during.running),
		payable: minDecimal(remaining, during.expected),
		remaining,
	};
}

function crossesPeriod(row: FocusBillingRow, window: BilledWindow) {
	return (
		window.start - utcMillis(row.chargePeriodStart) >= DAY ||
		utcMillis(row.chargePeriodEnd) - window.end >= DAY
	);
}

function billedAfterStop(
	item: QuotedResource,
	rows: readonly FocusBillingRow[],
	amounts: ReturnType<typeof quotedAmounts>,
	pauses: readonly Span[],
) {
	if (item.once) return DECIMAL_ZERO;
	const stopped = sumAmounts(
		rows.map((row) => {
			const covered = {
				start: utcMillis(row.chargePeriodStart),
				end: utcMillis(row.chargePeriodEnd),
			};
			const paused = pauses.reduce(
				(ms, pause) => ms + overlap(covered, pause),
				0,
			);
			return portion(
				total([row]),
				millis(paused),
				millis(covered.end - covered.start),
			);
		}),
	);
	const excess = minDecimal(
		subtractDecimal(stopped, amounts.whileStopped),
		subtractDecimal(total(rows), amounts.expected),
	);
	return excess.coefficient > 0n ? excess : DECIMAL_ZERO;
}

function usageCauses(
	item: QuotedResource,
	rows: readonly FocusBillingRow[],
	expected: Decimal,
	subject: BillingSubject,
): Cause[] {
	const difference = subtractDecimal(total(rows), expected);
	const rate = amount(item.amount);
	const quantity = amount(item.quantity ?? "0");
	const measured =
		quantity.coefficient !== 0n &&
		rows.every(({ consumedUnit }) => consumedUnit === item.unit);
	if (!measured)
		return [{ code: "usage-or-price-changed", subject, amount: difference }];
	const used = sumAmounts(
		rows.map(({ consumedQuantity }) => amount(consumedQuantity ?? "0")),
	);
	const atQuotedPrice = portion(rate, used, quantity);
	const usage = subtractDecimal(atQuotedPrice, expected);
	return [
		{ code: "usage-changed", subject, amount: usage },
		{
			code: "price-changed",
			subject,
			amount: subtractDecimal(difference, usage),
		},
	];
}

function unquotedCode(
	row: FocusBillingRow,
	pauses: readonly Span[],
): VarianceCode {
	if (row.resourceId === undefined) return "unattributed-charge";
	const start = utcMillis(row.chargePeriodStart);
	return pauses.some((pause) => pause.start <= start && start < pause.end)
		? "billed-after-stop"
		: "not-in-quote";
}

function resourceLine(
	id: string | null,
	rows: readonly FocusBillingRow[],
	window: BilledWindow,
	terms: Terms,
	settled: boolean,
): Line {
	const subject: BillingSubject = { kind: "resource", id };
	const billed = rows.length ? total(rows) : null;
	const item = terms.quote.resources.find(({ resource }) => resource === id);
	const kinds = grouped(rows, (row) => chargeKind(row, window));
	const regular = kinds.get("regular") ?? [];
	const covered = comparedSpan(window, regular, terms, settled);
	const amounts = item
		? quotedAmounts(item, covered, terms)
		: {
				quoted: DECIMAL_ZERO,
				expected: DECIMAL_ZERO,
				whileStopped: DECIMAL_ZERO,
			};
	const comparable =
		covered.end > covered.start && amounts.expected.coefficient === 0n;
	if (item && !regular.length && !comparable)
		return {
			subject,
			billed,
			result: unknown(settled ? "missing-bill" : "not-billed-yet"),
		};
	if (item && !item.once && regular.some((row) => crossesPeriod(row, window)))
		return { subject, billed, result: unknown("charge-crosses-period") };
	if (
		item &&
		!item.once &&
		regular.length &&
		hasGap(item, regular, covered, terms)
	)
		return { subject, billed, result: unknown("bill-has-gaps") };
	const separate = (["adjustment", "tax", "late-invoice"] as const).map(
		(code): Cause => ({ code, subject, amount: total(kinds.get(code) ?? []) }),
	);
	const afterStop = item
		? billedAfterStop(item, regular, amounts, terms.pauses)
		: DECIMAL_ZERO;
	const explained = item
		? [
				{
					code: "app-stopped",
					subject,
					amount: subtractDecimal(amounts.expected, amounts.quoted),
				} as const,
				{ code: "billed-after-stop", subject, amount: afterStop } as const,
				...usageCauses(
					item,
					regular,
					addDecimal(amounts.expected, afterStop),
					subject,
				),
			]
		: regular.map(
				(row): Cause => ({
					code: unquotedCode(row, terms.pauses),
					subject,
					amount: total([row]),
				}),
			);
	return {
		subject,
		billed,
		result: {
			status: "priced",
			quoted: amounts.quoted,
			billed: total(rows),
			causes: [...separate, ...explained],
		},
	};
}

function creditLine(
	id: string | null,
	rows: readonly FocusBillingRow[],
	window: BilledWindow,
	terms: Terms,
	settled: boolean,
): Line {
	const subject: BillingSubject = { kind: "credit", id };
	const billed = rows.length ? total(rows) : null;
	const { credit } = terms.quote;
	if (credit?.id !== id)
		return {
			subject,
			billed,
			result: {
				status: "priced",
				quoted: DECIMAL_ZERO,
				billed: total(rows),
				causes: [{ code: "credit-not-in-quote", subject, amount: total(rows) }],
			},
		};
	const charges = window.rows.filter(({ category }) => category !== "credit");
	const covered = comparedSpan(window, charges, terms, settled);
	const { quoted, unexpired, unspent, due } = creditSteps(
		credit,
		covered,
		terms,
		({ resource }) =>
			comparedSpan(
				window,
				charges.filter(({ resourceId }) => resourceId === resource),
				terms,
				settled,
			),
	);
	const late = rows.filter((row) => isLate(row, window));
	const own = rows.filter((row) => !isLate(row, window));
	const difference = addDecimal(total(own), due);
	const stillPosting = !settled && covered.end - billedThrough(own) >= DAY;
	if (stillPosting && difference.coefficient > 0n)
		return { subject, billed, result: unknown("not-billed-yet") };
	return {
		subject,
		billed,
		result: {
			status: "priced",
			quoted: negateDecimal(quoted),
			billed: total(rows),
			causes: [
				{ code: "late-invoice", subject, amount: total(late) },
				{
					code: "credit-expired",
					subject,
					amount: subtractDecimal(quoted, unexpired),
				},
				{
					code: "credit-used-up",
					subject,
					amount: subtractDecimal(unexpired, unspent),
				},
				{ code: "app-stopped", subject, amount: subtractDecimal(unspent, due) },
				{
					code:
						difference.coefficient < 0n
							? "larger-credit"
							: "credit-not-applied",
					subject,
					amount: difference,
				},
			],
		},
	};
}

function mergeCauses(causes: readonly Cause[]) {
	const merged = grouped(causes, ({ code, subject }) =>
		JSON.stringify([code, subject.kind, subject.id]),
	);
	return [...merged.values()].flatMap((same) => {
		const [first] = same;
		return first
			? [{ ...first, amount: sumAmounts(same.map((cause) => cause.amount)) }]
			: [];
	});
}

function compared(
	{ quoted, billed, causes }: Omit<Priced, "status">,
	{ round, thresholdBps }: Terms,
	subject: BillingSubject,
): BillingComparison {
	const roundedQuote = round(quoted);
	const delta = subtractDecimal(round(billed), roundedQuote);
	const rounded = mergeCauses(causes).map((cause) => ({
		...cause,
		amount: round(cause.amount),
	}));
	const residue = subtractDecimal(
		delta,
		sumAmounts(rounded.map((cause) => cause.amount)),
	);
	const material =
		compareDecimal(
			multiplyDecimal(magnitude(delta), decimalFromBigInt(10_000n)),
			multiplyDecimal(
				magnitude(roundedQuote),
				decimalFromBigInt(BigInt(thresholdBps)),
			),
		) > 0;
	return {
		status: "compared",
		quoted: formatDecimal(roundedQuote),
		delta: formatDecimal(delta),
		material,
		causes: [
			...rounded,
			{ code: "rounding", subject, amount: residue } as const,
		]
			.filter((cause) => cause.amount.coefficient !== 0n)
			.map((cause) => ({ ...cause, amount: formatDecimal(cause.amount) })),
	};
}

function groups(
	rows: readonly FocusBillingRow[],
	currency: string,
): BilledGroup[] {
	const keyed = grouped(rows, ({ resourceId, creditId }) =>
		JSON.stringify([resourceId ?? null, creditId ?? null]),
	);
	return [...keyed.values()].map((members) => ({
		resource: members[0]?.resourceId ?? null,
		creditId: members[0]?.creditId ?? null,
		currency,
		billed: formatDecimal(total(members)),
		chargeIds: members.map(({ providerChargeId }) => providerChargeId).sort(),
	}));
}

function windowReason(
	window: BilledWindow,
	{ quoted, quote }: Terms,
	currency: string,
	settled: boolean,
	overlapping: boolean,
): UnknownReason | undefined {
	if (window.partialIds.size) return "partial-bill";
	if (window.knownIds.size) return "prior-charges-missing";
	if (currency !== quote.currency) return "currency-not-quoted";
	if (overlapping) return "overlapping-periods";
	const beforeQuote = window.rows.some(
		(row) =>
			chargeKind(row, window) === "regular" &&
			utcMillis(row.chargePeriodStart) < quoted.start,
	);
	if (window.end <= quoted.start || beforeQuote) return "period-before-quote";
	if (!window.rows.length) return settled ? "missing-bill" : "not-billed-yet";
	return undefined;
}

function windowLines(
	window: BilledWindow,
	rows: readonly FocusBillingRow[],
	terms: Terms,
	currency: string,
	settled: boolean,
): Line[] {
	const { quote } = terms;
	const own = currency === quote.currency;
	const [credits, charges] = [
		rows.filter(({ category }) => category === "credit"),
		rows.filter(({ category }) => category !== "credit"),
	];
	const resourceIds = new Set([
		...(own ? quote.resources.map(({ resource }) => resource) : []),
		...charges.map(({ resourceId }) => resourceId ?? null),
	]);
	const creditIds = new Set([
		...(own && quote.credit ? [quote.credit.id] : []),
		...credits.map(({ creditId }) => creditId ?? null),
	]);
	return [
		...[...resourceIds].map((id) =>
			resourceLine(
				id,
				charges.filter((row) => (row.resourceId ?? null) === id),
				window,
				terms,
				settled,
			),
		),
		...[...creditIds].map((id) =>
			creditLine(
				id,
				credits.filter((row) => (row.creditId ?? null) === id),
				window,
				terms,
				settled,
			),
		),
	];
}

function compareCurrency(
	window: BilledWindow,
	terms: Terms,
	currency: string,
	settled: boolean,
	overlapping: boolean,
): BilledTotal {
	const billedRows = window.rows.filter(
		(row) => row.currency === currency && row.completeness === "complete",
	);
	const blocked = windowReason(window, terms, currency, settled, overlapping);
	const round = currency === terms.quote.currency ? terms.round : undefined;
	const money = (value: Decimal) => formatDecimal(round ? round(value) : value);
	const lines = windowLines(window, billedRows, terms, currency, settled);
	const results = lines.map(({ result }) => result);
	const known = results.filter((result) => result.status === "priced");
	const gap = blocked
		? unknown(blocked)
		: results.find((result) => result.status === "unknown");
	const subject: BillingSubject = { kind: "total", id: null };
	return {
		currency,
		billed: billedRows.length ? money(total(billedRows)) : null,
		comparison:
			gap ??
			compared(
				{
					quoted: sumAmounts(known.map((line) => line.quoted)),
					billed: total(billedRows),
					causes: known.flatMap((line) => line.causes),
				},
				terms,
				subject,
			),
		lines: lines.map(({ subject: owner, billed, result }) => ({
			subject: owner,
			billed: billed && money(billed),
			comparison: blocked
				? unknown(blocked)
				: result.status === "unknown"
					? result
					: compared(result, terms, owner),
		})),
		groups: groups(billedRows, currency),
	};
}

export function compareBilling(input: BillingComparisonInput) {
	const terms = billingTerms(
		input.quote,
		input.pauses ?? [],
		input.thresholdBps,
	);
	const asOf = utcMillis(input.asOf);
	const { windows, suppressedChargeIds, newCharges } = collectWindows(input);
	return {
		suppressedChargeIds,
		newCharges,
		windows: windows.map((window): WindowComparison => {
			const settled = window.end <= asOf;
			const overlapping = windows.some(
				(other) => other !== window && overlap(other, window) > 0,
			);
			const currencies = new Set([
				input.quote.currency,
				...window.rows.map(({ currency }) => currency),
			]);
			return {
				window: window.window,
				settled,
				partialChargeIds: [...window.partialIds],
				totals: [...currencies].map((currency) =>
					compareCurrency(window, terms, currency, settled, overlapping),
				),
			};
		}),
	};
}
export type BillingComparisonResult = ReturnType<typeof compareBilling>;
