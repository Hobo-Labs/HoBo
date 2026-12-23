import {
	addDecimal,
	compareDecimal,
	type Decimal,
	formatDecimal,
	parseDecimal,
} from "@hobo/economics-calculator";
import {
	type PlacementCostBook,
	type PlacementInventory,
	type PlacementLine,
	type PlacementSection,
	type PlacementStatement,
	placementCreditLine,
	placementDate,
	placementModelLine,
	placementMoney,
	placementReason,
	placementStatement,
} from "./placement-statement.js";

type Terms = PlacementCostBook["quotes"]["terms"][number];
type Compared = Extract<PlacementStatement, { options: readonly object[] }>;
type Option = Compared["options"][number];
type Estimate = Extract<Option, { status: "estimated" }>;

export type PlacementPlan = {
	readonly id: string;
	readonly choice: Terms["choice"];
	readonly firstMonth: string;
	readonly laterMonth: string;
	readonly payer: string;
	readonly region: string;
	readonly account: string;
	readonly storedGib: string;
	readonly movedGib: string;
	readonly moveCost: string;
	readonly quoteExpiresDay: number;
	readonly credit: Estimate["credit"];
	readonly monthlyAfterStop: string;
};
type Fix =
	| { readonly kind: "change-region"; readonly region: string }
	| { readonly kind: "add-account"; readonly account: string }
	| { readonly kind: "refresh-quote" }
	| { readonly kind: "fix-credit" }
	| { readonly kind: "complete-rates" };
export type PlacementRemedy =
	| { readonly kind: "set-limit" }
	| { readonly kind: "raise-limit"; readonly amount: string }
	| (Fix & { readonly ids: readonly string[] });
export type PlacementRecommendation = {
	readonly statement: PlacementStatement;
	readonly plan: PlacementPlan | null;
	readonly overLimitIds: readonly string[];
	readonly remedies: readonly PlacementRemedy[];
};

function decimal(value: string) {
	const parsed = parseDecimal(value);
	if (!parsed) throw new RangeError(`Invalid amount ${value}`);
	return parsed;
}

function total(values: readonly (string | undefined)[]): Decimal {
	return values
		.map((value) => decimal(value ?? "0"))
		.reduce(addDecimal, decimal("0"));
}

function planOf(
	option: Estimate,
	terms: Terms,
	usage: PlacementCostBook["usage"],
): PlacementPlan {
	const moving = option.choice === "move";
	const retained = usage.map(({ retainedGib }) => retainedGib);
	return {
		id: option.id,
		choice: option.choice,
		firstMonth: option.total,
		laterMonth: option.monthlyAfterCredit,
		payer: option.payer,
		region: terms.region,
		account: terms.account,
		storedGib: formatDecimal(
			total([...retained, ...usage.map(({ backupGib }) => backupGib)]),
		),
		movedGib: moving ? formatDecimal(total(retained)) : "0",
		moveCost: option.moveCost,
		quoteExpiresDay: option.validUntilDay,
		credit: option.credit,
		monthlyAfterStop: option.monthlyAfterStop,
	};
}

function fixFor(option: Option, terms: Terms): Fix | undefined {
	if (option.status === "estimated") return;
	if (option.status === "unpriced")
		return option.reasons.some((code) => code.startsWith("credit-"))
			? { kind: "fix-credit" }
			: { kind: "complete-rates" };
	const [reason, ...others] = option.reasons;
	if (others.length) return;
	switch (reason) {
		case "region":
			return { kind: "change-region", region: terms.region };
		case "account":
			return { kind: "add-account", account: terms.account };
		case "expired-quote":
			return { kind: "refresh-quote" };
		default:
			return;
	}
}

function fixes(
	options: readonly Option[],
	termsOf: (id: string) => Terms | undefined,
): PlacementRemedy[] {
	const found = options.flatMap((option) => {
		const terms = termsOf(option.id);
		const fix = terms && fixFor(option, terms);
		return fix ? [{ fix, key: JSON.stringify(fix), id: option.id }] : [];
	});
	return found
		.filter(({ key }, i) => found.findIndex((item) => item.key === key) === i)
		.map(({ fix, key }) => ({
			...fix,
			ids: found.filter((item) => item.key === key).map(({ id }) => id),
		}));
}

function raiseLimit(options: readonly Option[]): PlacementRemedy[] {
	const [cheapest] = options
		.filter((option) => option.status === "estimated")
		.sort((a, b) => compareDecimal(decimal(a.total), decimal(b.total)));
	return cheapest ? [{ kind: "raise-limit", amount: cheapest.total }] : [];
}

function remediesFor(
	{ options, reasons }: Compared,
	termsOf: (id: string) => Terms | undefined,
): PlacementRemedy[] {
	const serving = options.filter(({ choice }) => choice !== "pause");
	if (!reasons.length) return [{ kind: "set-limit" }];
	if (reasons.includes("unpriced-hosting"))
		return fixes(
			serving.filter(({ status }) => status === "unpriced"),
			termsOf,
		);
	return [
		...(reasons.includes("over-budget") ? raiseLimit(serving) : []),
		...fixes(serving, termsOf),
	];
}

function overLimit({ limit, options }: Compared) {
	if (limit === null) return [];
	return options.flatMap((option) =>
		option.status === "estimated" &&
		compareDecimal(decimal(option.total), decimal(limit)) > 0
			? [option.id]
			: [],
	);
}

export function placementRecommendation(
	book: PlacementCostBook,
	inventory: PlacementInventory,
): PlacementRecommendation {
	const statement = placementStatement(book, inventory);
	if (!("options" in statement))
		return { statement, plan: null, overLimitIds: [], remedies: [] };
	const overLimitIds = overLimit(statement);
	const termsOf = (id: string) =>
		book.quotes.terms.find((term) => term.id === id);
	const selected = statement.options.find(
		({ id }) => id === statement.selectedId,
	);
	const selectedTerms = selected && termsOf(selected.id);
	if (selected?.status === "estimated" && selectedTerms)
		return {
			statement,
			plan: planOf(selected, selectedTerms, book.usage),
			overLimitIds,
			remedies: [],
		};
	return {
		statement,
		plan: null,
		overLimitIds,
		remedies: remediesFor(statement, termsOf),
	};
}

export const PLACEMENT_RECOMMENDATION_BASIS =
	"The recommendation has the lowest estimated first month of the options listed here. It does not promise a saving.";

const TITLES = {
	stay: "Recommended: keep your current hosting",
	move: "Recommended: move to new hosting",
	pause: "Recommended: pause the app",
} as const satisfies Record<PlacementPlan["choice"], string>;

function remedyText(
	remedy: PlacementRemedy,
	cash: (value: string) => string,
): string {
	switch (remedy.kind) {
		case "set-limit":
			return "Set a first-month limit to get a recommendation.";
		case "raise-limit":
			return `Raise the first-month limit to ${cash(remedy.amount)}. That is the lowest estimate.`;
		case "change-region":
			return `Change the region to ${remedy.region} to consider ${remedy.ids.join(", ")} instead.`;
		case "add-account":
			return `Add your ${remedy.account} account to consider ${remedy.ids.join(", ")}.`;
		case "refresh-quote":
			return `Get a current price for ${remedy.ids.join(", ")}.`;
		case "fix-credit":
			return `Correct the credit currency or dates for ${remedy.ids.join(", ")}.`;
		case "complete-rates":
			return `Get the missing rates for ${remedy.ids.join(", ")}.`;
	}
}

export type PlacementRecommendationView = {
	readonly summary: PlacementSection;
	readonly model: PlacementLine | null;
	readonly details: PlacementSection | null;
	readonly remedies: readonly string[];
};

export function placementRecommendationView({
	statement,
	plan,
	overLimitIds,
	remedies,
}: PlacementRecommendation): PlacementRecommendationView {
	const cash = (value: string) =>
		"options" in statement
			? placementMoney(statement.currency, statement.minorDigits, value)
			: value;
	const model = "options" in statement ? placementModelLine(statement) : null;
	if (!plan)
		return {
			summary: {
				title: statement.reasons.length
					? "No plan fits yet"
					: "No recommendation yet",
				lines: statement.reasons.map((code) => ({
					label: code,
					value: placementReason(code),
				})),
			},
			model,
			details: null,
			remedies: remedies.map((remedy) => remedyText(remedy, cash)),
		};
	const first = cash(plan.firstMonth);
	const later = cash(plan.laterMonth);
	return {
		summary: {
			title: TITLES[plan.choice],
			lines: [
				{
					label: "Estimated cost a month",
					value:
						first === later && !plan.credit
							? first
							: `${first} first, then ${plan.credit ? "up to " : ""}${later}`,
				},
				{ label: "Who pays", value: plan.payer },
				{ label: "Region", value: plan.region },
				{ label: "Account", value: plan.account },
				{ label: "Data kept after a stop", value: `${plan.storedGib} GiB` },
				{
					label: "Cost a month after a stop",
					value: cash(plan.monthlyAfterStop),
				},
				...(plan.credit
					? [
							{
								label: "Credit",
								value: placementCreditLine(
									plan.credit,
									statement.startDay,
									cash,
								),
							},
						]
					: []),
				{ label: "Price expires", value: placementDate(plan.quoteExpiresDay) },
			],
		},
		model,
		details: {
			title: "Provider, resources and move",
			lines: [
				{ label: "Provider", value: plan.id },
				{ label: "Resources", value: statement.resources.join(", ") },
				{
					label: "Move",
					value:
						plan.choice === "move"
							? `Copy ${plan.movedGib} GiB once, ${cash(plan.moveCost)}`
							: "Nothing to move",
				},
				...(overLimitIds.length
					? [{ label: "Over your limit", value: overLimitIds.join(", ") }]
					: []),
			],
		},
		remedies: [],
	};
}
