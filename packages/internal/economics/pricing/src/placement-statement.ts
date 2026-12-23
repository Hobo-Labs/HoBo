import { collectUnique } from "@hobo/core/collect-unique";
import { asJsonObject, type JsonValue } from "@hobo/core/json";
import {
	parseUntrustedRecord,
	toNullPrototypeJson,
} from "@hobo/core/untrusted-record";
import {
	addDecimal,
	comparePlacementCosts,
	type Decimal,
	decimalFromBigInt,
	formatDecimal,
	minDecimal,
	multiplyDecimal,
	type PlacementComparison,
	parseDecimal,
	parsePlacementComparison,
	roundDecimalToMultiple,
	subtractDecimal,
} from "@hobo/economics-calculator";
import type { ApprovedQuote } from "./_generated/cue/billing_record/types.js";
import { parsePlacementUsage } from "./_generated/cue/placement_usage/parse.js";
import type { ResourceUsage } from "./_generated/cue/placement_usage/types.js";

type Derived =
	| "workload"
	| "startDay"
	| "services"
	| "retainedGib"
	| "migrationGib"
	| "backupGib"
	| "dailyEgressGib"
	| "dailyBuildMinutes";
export type PlacementQuotes = Omit<PlacementComparison, Derived>;
export type PlacementCostBook = {
	readonly usage: readonly ResourceUsage[];
	readonly quotes: PlacementQuotes;
};
export type PlacementInventory = {
	readonly workload: string;
	readonly startDay: number;
	readonly resources: readonly {
		readonly name: string;
		readonly service: boolean;
	}[];
};

const MEASURES = {
	retainedGib: "retained-storage",
	backupGib: "backup-storage",
	dailyEgressGib: "network",
	dailyBuildMinutes: "builds",
} as const satisfies Partial<Record<keyof ResourceUsage, string>>;
type Measure = keyof typeof MEASURES;
const measures = Object.keys(MEASURES) as Measure[];
const DERIVED = {
	workload: "app",
	startDay: 0,
	services: 1,
	retainedGib: "0",
	migrationGib: "0",
	backupGib: "0",
	dailyEgressGib: "0",
	dailyBuildMinutes: "0",
} as const satisfies Pick<PlacementComparison, Derived>;
const MONTH = decimalFromBigInt(30n);
const LAST_DAY = 2_932_896;

function decimal(value: string) {
	const parsed = parseDecimal(value);
	if (!parsed) throw new RangeError(`Invalid amount ${value}`);
	return parsed;
}

function sum(values: readonly string[]) {
	return values.map(decimal).reduce(addDecimal, decimal("0"));
}

function unique<Item>(
	items: readonly Item[],
	key: (item: Item) => string,
	subject: string,
) {
	const collected = collectUnique(items, key, () => false);
	if (collected.kind === "conflict")
		throw new RangeError(
			`${subject} lists ${String(collected.error.key)} more than once`,
		);
	return collected.entries;
}

function coverage(
	usage: readonly ResourceUsage[],
	{ resources }: PlacementInventory,
) {
	const rows = unique(usage, ({ resource }) => resource, "Usage");
	const known = unique(resources, ({ name }) => name, "The app");
	return [
		...resources.flatMap(({ name }) => {
			const row = rows.get(name);
			if (!row) return [`missing-usage:${name}`];
			return measures
				.filter((measure) => row[measure] === undefined)
				.map((measure) => `missing-usage:${name}:${MEASURES[measure]}`);
		}),
		...usage
			.filter(({ resource }) => !known.has(resource))
			.map(({ resource }) => `unlisted-resource:${resource}`),
	];
}

function comparison(
	quotes: PlacementQuotes,
	usage: readonly ResourceUsage[],
	inventory: PlacementInventory,
): PlacementComparison {
	const total = (measure: Measure) =>
		formatDecimal(sum(usage.map((row) => row[measure] ?? "0")));
	return {
		...quotes,
		workload: inventory.workload,
		startDay: inventory.startDay,
		services: inventory.resources.filter(({ service }) => service).length,
		retainedGib: total("retainedGib"),
		migrationGib: total("retainedGib"),
		backupGib: total("backupGib"),
		dailyEgressGib: total("dailyEgressGib"),
		dailyBuildMinutes: total("dailyBuildMinutes"),
	};
}

type Comparison = ReturnType<typeof comparePlacementCosts>;
type Option = Comparison["options"][number];
type Terms = PlacementQuotes["terms"][number];

function gap(missing: string) {
	return missing.startsWith("credit-") ? missing : `missing-rate:${missing}`;
}

function price(option: Option, terms: Terms) {
	const context = {
		id: option.id,
		choice: option.choice,
		payer: option.payer,
		source: option.source,
		quotedDay: option.quotedDay,
		validUntilDay: terms.validUntilDay,
	};
	if (option.status === "excluded")
		return {
			...context,
			status: option.status,
			reasons: option.reasons,
		} as const;
	if (option.status === "unpriced")
		return {
			...context,
			status: option.status,
			reasons: option.missing.map(gap),
		} as const;
	return {
		...context,
		status: option.status,
		totals: option.totals,
		credit: terms.credit,
	} as const;
}

function costs(
	{
		totals,
		credit,
	}: Pick<
		Extract<ReturnType<typeof price>, { status: "estimated" }>,
		"totals" | "credit"
	>,
	baseline: string | undefined,
	round: (value: Decimal) => string,
) {
	const { daily } = totals;
	const recurring = multiplyDecimal(sum(Object.values(daily)), MONTH);
	const once = sum([totals.transfer, totals.overlap]);
	const beforeCredit = round(addDecimal(recurring, once));
	return {
		beforeCredit,
		moveCost: round(once),
		credit: credit
			? {
					applied: formatDecimal(
						subtractDecimal(decimal(beforeCredit), decimal(totals.day30)),
					),
					granted: formatDecimal(decimal(credit.amount)),
					startsDay: credit.starts ?? null,
					expiresDay: credit.expires,
				}
			: null,
		total: totals.day30,
		changeFromBaseline:
			baseline === undefined
				? null
				: round(subtractDecimal(decimal(totals.day30), decimal(baseline))),
		monthlyAfterCredit: round(recurring),
		monthlyAfterStop: round(
			multiplyDecimal(sum([daily.disk, daily.backups]), MONTH),
		),
	};
}

function refusal(result: Comparison) {
	const { recommendation } = result;
	if (recommendation)
		return recommendation.selectedId === null ? [recommendation.reason] : [];
	const serving = result.options.filter(({ choice }) => choice !== "pause");
	if (serving.some(({ status }) => status === "unpriced"))
		return ["unpriced-hosting"];
	return serving.some(({ status }) => status === "estimated")
		? []
		: ["no-compatible-hosting"];
}

export function placementQuote(
	book: PlacementCostBook,
	inventory: PlacementInventory,
	optionId: string,
): ApprovedQuote {
	const statement = placementStatement(book, inventory);
	const priced =
		"options" in statement
			? statement.options.find(({ id }) => id === optionId)
			: undefined;
	const usage = parsePlacementUsage({ usage: book.usage }).usage ?? [];
	const option = comparePlacementCosts(
		comparison(book.quotes, usage, inventory),
	).options.find(({ id }) => id === optionId);
	if (priced?.status !== "estimated" || option?.status !== "estimated")
		throw new RangeError(`${optionId} has no complete estimate to approve`);
	const instant = (day: number) =>
		new Date(day * 86_400_000).toISOString().replace(".000Z", "Z");
	const monthly = (resource: string, daily: string) => {
		const amount = formatDecimal(multiplyDecimal(decimal(daily), MONTH));
		const kept = resource === "disk" || resource === "backups";
		return { resource, amount, stoppedAmount: kept ? amount : "0" };
	};
	const { hosting, ...others } = option.totals.daily;
	const moving = formatDecimal(
		sum([option.totals.transfer, option.totals.overlap]),
	);
	return {
		currency: book.quotes.currency,
		minorDigits: book.quotes.minorDigits,
		window: {
			start: instant(inventory.startDay),
			end: instant(inventory.startDay + 30),
		},
		resources: [
			monthly("hosting", hosting),
			...[
				...Object.entries(others).map(([name, daily]) => monthly(name, daily)),
				{ resource: "move", amount: moving, stoppedAmount: "0", once: true },
			].filter(({ amount }) => amount !== "0"),
		],
		...(priced.credit && {
			credit: {
				id: optionId,
				granted: priced.credit.granted,
				applied: formatDecimal(
					minDecimal(
						decimal(priced.credit.applied),
						decimal(priced.credit.granted),
					),
				),
				expires: instant(priced.credit.expiresDay),
				...(priced.credit.startsDay !== null && {
					starts: instant(priced.credit.startsDay),
				}),
			},
		}),
	};
}

export function placementStatement(
	book: PlacementCostBook,
	inventory: PlacementInventory,
) {
	const usage = parsePlacementUsage({ usage: book.usage }).usage ?? [];
	const { quotes } = book;
	const header = {
		workload: inventory.workload,
		startDay: inventory.startDay,
		resources: inventory.resources.map(({ name }) => name),
	};
	const gaps = coverage(usage, inventory);
	const services = inventory.resources.filter(({ service }) => service);
	if (!services.length) gaps.push("no-service");
	if (gaps.length)
		return { ...header, status: "refused", reasons: gaps } as const;

	const result = comparePlacementCosts(comparison(quotes, usage, inventory));
	const unit = { coefficient: 1n, scale: quotes.minorDigits };
	const round = (value: Decimal) => {
		const negative = value.coefficient < 0n;
		const absolute = negative
			? { ...value, coefficient: -value.coefficient }
			: value;
		const rounded = roundDecimalToMultiple(absolute, unit, "half-up");
		if (!rounded) throw new RangeError("Invalid minor unit");
		return formatDecimal(
			negative ? { ...rounded, coefficient: -rounded.coefficient } : rounded,
		);
	};
	const terms = unique(quotes.terms, ({ id }) => id, "The price list");
	const priced = result.options.map((option) => {
		const term = terms.get(option.id);
		if (!term) throw new RangeError(`Missing price terms ${option.id}`);
		return price(option, term);
	});
	const incumbent = priced.find(({ choice }) => choice === "stay");
	const baseline =
		incumbent?.status === "estimated" ? incumbent.totals.day30 : undefined;
	const reasons = refusal(result);
	return {
		...header,
		status: reasons.length ? "refused" : "priced",
		reasons,
		currency: quotes.currency,
		minorDigits: quotes.minorDigits,
		limit: quotes.maxFirstMonthCost ?? null,
		selectedId: result.recommendation?.selectedId ?? null,
		baseline: baseline ?? null,
		options: priced.map((option) => {
			if (option.status !== "estimated") return option;
			const { totals, credit, ...rest } = option;
			return { ...rest, ...costs({ totals, credit }, baseline, round) };
		}),
		model: result.model ?? null,
	} as const;
}
export type PlacementStatement = ReturnType<typeof placementStatement>;

export const PLACEMENT_ASSUMPTIONS = [
	"A month is 30 days, starting on the plan date.",
	"Usage stays at the declared amounts.",
	"Moving copies the whole disk once.",
	"Stopping the app keeps its disk and backups, and they still cost money.",
	"This is an estimate from the quoted rates. The provider’s invoice can be higher.",
] as const;

const REASONS = new Map([
	["currency", "is priced in another currency"],
	["region", "is not in the requested region"],
	["account", "needs an account you have not listed"],
	["private-network", "has no private network"],
	["service-count", "cannot run this many services"],
	["per-service-cpu", "has too little CPU for each service"],
	["per-service-memory", "has too little memory for each service"],
	["future-quote", "has a quote that starts after this plan"],
	["expired-quote", "has an expired quote"],
	["credit-currency", "has a credit in another currency"],
	["credit-window", "has a credit that ends before it starts"],
	["over-budget", "No option fits the first-month limit."],
	[
		"unpriced-hosting",
		"An option has a missing rate or an invalid credit, so no plan is priced.",
	],
	["no-compatible-hosting", "No option can host this app."],
	["no-service", "The app has no service to host."],
	["missing-model-usage", "Token usage is not declared."],
	["missing-model-quote", "No current model rate is declared."],
	["model-currency", "The model rate is in another currency."],
	["model-quote-outside-validity", "The model rate is not valid on this date."],
]);

export function placementReason(code: string) {
	const known = REASONS.get(code);
	if (known) return known;
	const [kind, ...rest] = code.split(":");
	const detail = rest.join(":");
	switch (kind) {
		case "missing-usage":
			return `Usage is not declared for ${detail}.`;
		case "unlisted-resource":
			return `${detail} has declared usage but is not in the app.`;
		case "missing-rate":
			return `has no ${detail} rate`;
		case "feature":
			return `lacks ${detail}`;
		default:
			return code;
	}
}

export function placementDate(day: number) {
	return new Date(day * 86_400_000).toISOString().slice(0, 10);
}

export type PlacementLine = {
	readonly label: string;
	readonly value: string;
};
export type PlacementSection = {
	readonly title: string;
	readonly lines: readonly PlacementLine[];
};

export function placementMoney(
	currency: string,
	minorDigits: number,
	value: string,
) {
	const [whole = "0", fraction = ""] = value.split(".");
	const digits = fraction.padEnd(minorDigits, "0");
	return `${currency} ${whole}${digits ? `.${digits}` : ""}`;
}

export function placementCreditLine(
	{ applied, granted, startsDay, expiresDay }: Credit,
	startDay: number,
	cash: (value: string) => string,
) {
	const start =
		startsDay !== null && startsDay > startDay
			? `starts ${placementDate(startsDay)}, `
			: "";
	const end = expiresDay > startDay ? "expires" : "expired";
	return `${cash(applied)} of ${cash(granted)} used, ${start}${end} ${placementDate(expiresDay)}`;
}

function heading(
	{ id, choice }: Compared["options"][number],
	selectedId: string | null,
) {
	if (choice === "pause") return `${id} (app offline)`;
	return id === selectedId ? `${id} (selected)` : id;
}

type Compared = Extract<PlacementStatement, { options: readonly object[] }>;
type Credit = NonNullable<
	Extract<Compared["options"][number], { status: "estimated" }>["credit"]
>;

export function placementModelLine({
	model,
	minorDigits,
}: Compared): PlacementLine {
	const label = "AI model, billed separately";
	if (!model) return { label, value: "Unknown. No model is declared." };
	if (model.kind === "local")
		return { label, value: "Runs on your host, with no per-token charge." };
	if (model.kind === "user-managed-subscription")
		return { label, value: "Billed by your own subscription. Amount unknown." };
	if ("reason" in model && model.reason)
		return { label, value: `Unknown. ${placementReason(model.reason)}` };
	if (!("dailyEstimate" in model)) return { label, value: "Unknown." };
	return {
		label,
		value: `${placementMoney(model.currency, minorDigits, model.dailyEstimate)} a day, from ${model.source} dated ${placementDate(model.quotedDay)}`,
	};
}

export function placementSections(
	statement: PlacementStatement,
): readonly PlacementSection[] {
	const summary: PlacementSection = {
		title:
			statement.status === "priced"
				? "Estimated hosting cost"
				: "options" in statement
					? "No plan to recommend"
					: "No cost estimate",
		lines: statement.reasons.map((code) => ({
			label: code,
			value: placementReason(code),
		})),
	};
	if (!("options" in statement)) return [summary];
	const cash = (value: string) =>
		placementMoney(statement.currency, statement.minorDigits, value);
	const options = statement.options.map((option): PlacementSection => {
		const title = heading(option, statement.selectedId);
		const source = {
			label: "Rate source",
			value: `${option.source}, dated ${placementDate(option.quotedDay)}, valid until ${placementDate(option.validUntilDay)}, paid by ${option.payer}`,
		};
		if (option.status !== "estimated")
			return {
				title,
				lines: [
					...option.reasons.map((code) => ({
						label: code,
						value: `${option.id} ${placementReason(code)}`,
					})),
					source,
				],
			};
		return {
			title,
			lines: [
				{
					label: "First month before credit",
					value: cash(option.beforeCredit),
				},
				{
					label: "Credit",
					value: option.credit
						? placementCreditLine(option.credit, statement.startDay, cash)
						: "None",
				},
				{ label: "First month after credit", value: cash(option.total) },
				{
					label: "Change from current hosting",
					value:
						option.changeFromBaseline === null
							? "Unknown. Current hosting has no estimate."
							: cash(option.changeFromBaseline),
				},
				{
					label: "Each month once credit ends",
					value: cash(option.monthlyAfterCredit),
				},
				{
					label: "Each month after you stop the app",
					value: cash(option.monthlyAfterStop),
				},
				source,
			],
		};
	});
	return [
		{
			...summary,
			lines: [
				...summary.lines,
				{
					label: "Current hosting, first month",
					value:
						statement.baseline === null ? "Unknown" : cash(statement.baseline),
				},
				...(statement.limit === null
					? []
					: [{ label: "First-month limit", value: cash(statement.limit) }]),
				placementModelLine(statement),
			],
		},
		...options,
	];
}

export function parsePlacementCostBook(value: JsonValue): PlacementCostBook {
	const book = asJsonObject(value);
	const extra = Object.keys(book).find(
		(key) => key !== "usage" && key !== "quotes",
	);
	if (extra) throw new RangeError(`Unknown field ${extra}`);
	const usage = parsePlacementUsage({ usage: book.usage }).usage ?? [];
	unique(usage, ({ resource }) => resource, "Usage");
	const quotes = new Map(parseUntrustedRecord(book.quotes));
	const derived = Object.keys(DERIVED).find((key) => quotes.has(key));
	if (derived)
		throw new RangeError(`quotes.${derived} comes from the app and its usage`);
	for (const [key, placeholder] of Object.entries(DERIVED))
		quotes.set(key, placeholder);
	const {
		workload: _workload,
		startDay: _startDay,
		services: _services,
		retainedGib: _retained,
		migrationGib: _migration,
		backupGib: _backup,
		dailyEgressGib: _egress,
		dailyBuildMinutes: _builds,
		...terms
	} = parsePlacementComparison(toNullPrototypeJson(quotes));
	comparePlacementCosts({ ...terms, ...DERIVED });
	const days = [
		terms.model?.quotedDay,
		terms.model?.validUntilDay,
		...terms.terms.flatMap(({ quotedDay, validUntilDay, credit }) => [
			quotedDay,
			validUntilDay,
			credit?.starts,
			credit?.expires,
		]),
	];
	if (days.some((day) => day !== undefined && day > LAST_DAY))
		throw new RangeError(`Dates must be ${placementDate(LAST_DAY)} or earlier`);
	return { usage, quotes: terms };
}
