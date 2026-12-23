import {
	PLACEMENT_RECOMMENDATION_BASIS,
	type PlacementRecommendationView,
	placementRecommendation,
	placementRecommendationView,
} from "@hobo/economics-pricing/placement-recommendation";
import {
	PLACEMENT_ASSUMPTIONS,
	type PlacementCostBook,
	type PlacementInventory,
	type PlacementLine,
	type PlacementSection,
	type PlacementStatement,
	placementSections,
} from "@hobo/economics-pricing/placement-statement";
import type { ModelChoice } from "@hobo/example-nod/src/first-use.ts";
import { ANYWHERE, type HostingNeeds } from "./hosting-needs.js";
import { declaredModel } from "./model-step.js";
import type { Place } from "./pool.js";
import { type App, PROVIDERS, type Provider, providers } from "./types.js";

const DAY = 86_400_000;
const QUOTED_DAY = Date.parse("2026-12-23") / DAY;
const VALID_DAYS = 90;
const SUPPORT = "support for this app";
const ROUTED = "permission to route here";
const BROWSER = "This browser";
const NO_ACCOUNT = "None needed";
const accountAt = (provider: Provider) => PROVIDERS[provider].label;

const plans = {
	cloudflare: [
		{ id: "Cloudflare Workers Free", serviceDay: "0" },
		{ id: "Cloudflare Workers Paid", serviceDay: "0.166666666667" },
	],
	netlify: [
		{ id: "Netlify Free", serviceDay: "0" },
		{ id: "Netlify Personal", serviceDay: "0.3" },
	],
	vercel: [
		{ id: "Vercel Hobby", serviceDay: "0" },
		{ id: "Vercel Pro", serviceDay: "0.666666666667" },
	],
} as const satisfies Record<
	Provider,
	readonly { id: string; serviceDay: string }[]
>;

const usage: PlacementCostBook["usage"] = [
	{
		resource: "site",
		retainedGib: "0",
		backupGib: "0",
		dailyEgressGib: "0.01",
		dailyBuildMinutes: "0",
	},
	{
		resource: "bookings",
		retainedGib: "0.001",
		backupGib: "0",
		dailyEgressGib: "0",
		dailyBuildMinutes: "0",
	},
];

export type HostingModel = NonNullable<PlacementCostBook["quotes"]["model"]>;
export const freeModel: HostingModel = {
	kind: "metered",
	source: "free model routes",
	currency: "USD",
	quotedDay: QUOTED_DAY,
	validUntilDay: QUOTED_DAY + VALID_DAYS,
	tokensPerDay: "1",
	pricePerToken: "0",
};
export type HostingInput = {
	readonly app: App;
	readonly resources: PlacementInventory["resources"];
	readonly places: readonly Place[];
	readonly local: boolean;
	readonly model: HostingModel | undefined;
	readonly ownerModel?: ModelChoice | undefined;
	readonly connected: readonly Provider[];
	readonly needs: HostingNeeds;
	readonly now: number;
};
type Terms = PlacementCostBook["quotes"]["terms"][number];

function recommend(input: HostingInput, model: HostingModel | undefined) {
	const { app, resources, places, local, connected, needs, now } = input;
	const startDay = Math.floor(now / DAY);
	const common = {
		region: ANYWHERE,
		currency: "USD",
		payer: "you",
		quotedDay: QUOTED_DAY,
		validUntilDay: QUOTED_DAY + VALID_DAYS,
		features: [SUPPORT, ROUTED],
		privateNetwork: false,
		maxServices: 1,
		maxCpuMilli: 1,
		maxMemoryMib: 1,
		diskGibDay: "0",
		egressGib: "0",
	} satisfies Partial<Terms>;
	const browser: Terms = {
		...common,
		id: BROWSER,
		account: NO_ACCOUNT,
		choice: "stay",
		source: "Your own device",
		quotedDay: startDay,
		validUntilDay: startDay + VALID_DAYS,
		features: [
			...(local ? [SUPPORT] : []),
			...(places.includes("browser") ? [ROUTED] : []),
		],
		serviceDay: "0",
	};
	const clouds = places.flatMap((place): Terms[] =>
		place === "browser"
			? []
			: plans[place].map((plan) => ({
					...common,
					...plan,
					account: accountAt(place),
					choice: "move",
					source: PROVIDERS[place].pricing,
					transferGib: "0",
					overlap: "0",
					...(needs.credit?.provider === place && {
						credit: {
							asset: "USD",
							amount: needs.credit.amount,
							expires: Date.parse(needs.credit.expires) / DAY,
						},
					}),
				})),
	);
	const names = new Set(resources.map(({ name }) => name));
	return placementRecommendation(
		{
			usage: usage.filter(({ resource }) => names.has(resource)),
			quotes: {
				region: needs.region,
				currency: "USD",
				minorDigits: 2,
				accounts: [
					NO_ACCOUNT,
					...(needs.connectedOnly ? connected : providers).map(accountAt),
				],
				maxFirstMonthCost: needs.limit,
				requiredFeatures: [SUPPORT, ROUTED],
				needsPrivateNetwork: false,
				cpuMilliPerService: 1,
				memoryMibPerService: 1,
				terms: [browser, ...clouds],
				...(model ? { model } : undefined),
			},
		},
		{ workload: app, startDay, resources },
	);
}

function modelled(input: HostingInput) {
	const { model } = input;
	const owned = declaredModel(input.ownerModel);
	if (owned) {
		const result = recommend(input, owned);
		if (result.plan?.id !== BROWSER) return { result, model: owned };
	}
	return { result: recommend(input, model), model };
}

export const hostingCosts = (input: HostingInput) => modelled(input).result;

export type CostView = {
	readonly summary: PlacementSection;
	readonly options: readonly (PlacementSection & { readonly total: string })[];
	readonly notes: readonly string[];
};

export function costView(
	statement: PlacementStatement,
	notes: readonly string[] = [],
): CostView {
	const [summary, ...options] = placementSections(statement);
	if (!summary) throw new Error("The cost statement is empty.");
	return {
		summary,
		options: options.map((option) => ({
			...option,
			total:
				option.lines.find(({ label }) => label === "First month after credit")
					?.value ?? "No estimate",
		})),
		notes:
			"options" in statement ? [...PLACEMENT_ASSUMPTIONS, ...notes] : notes,
	};
}

const paidPlans = new Set<string>(
	Object.values(plans)
		.flat()
		.filter(({ serviceDay }) => serviceDay !== "0")
		.map(({ id }) => id),
);

function planFee(option: CostView["options"][number], id: string | undefined) {
	if (!id || !paidPlans.has(id)) return option;
	const fee = option.lines.find(
		({ label }) => label === "Each month once credit ends",
	)?.value;
	return {
		...option,
		lines: option.lines.map((line) =>
			line.label === "Each month after you stop the app"
				? { ...line, value: `${fee} until you cancel the plan` }
				: line,
		),
	};
}

export type HostingView = {
	readonly recommendation: PlacementRecommendationView;
	readonly costs: CostView;
	readonly notes: readonly string[];
	readonly guide: { readonly text: string; readonly href: string } | undefined;
};

function onThisDevice(line: PlacementLine) {
	return line.label === "Region"
		? { ...line, value: "Wherever this device is" }
		: line;
}

export function hostingView(input: HostingInput): HostingView {
	const { result, model } = modelled(input);
	const recommendation = placementRecommendationView(result);
	const { summary } = recommendation;
	const ids =
		"options" in result.statement
			? result.statement.options.map(({ id }) => id)
			: [];
	const costs = costView(result.statement, [
		"Assumes 0.01 GiB of visits a day and almost no saved data, which fits each plan’s included allowance.",
	]);
	return {
		recommendation: {
			...recommendation,
			summary:
				result.plan?.id === BROWSER
					? { ...summary, lines: summary.lines.map(onThisDevice) }
					: summary,
			model: model ? recommendation.model : null,
		},
		costs: {
			...costs,
			options: costs.options.map((option, index) =>
				planFee(option, ids[index]),
			),
			summary: {
				...costs.summary,
				lines: costs.summary.lines.filter(
					({ label }) => !label.startsWith("AI model"),
				),
			},
		},
		notes: [
			...(input.ownerModel && result.plan?.id === BROWSER
				? [
						"This browser doesn’t use the model you chose for your server. Here, Nod sends chats to the models set under HoBo AI.",
					]
				: []),
			...(model && model.kind !== "local"
				? ["Signing in to a model or choosing its plan can cost extra."]
				: []),
			...(input.needs.region === ANYWHERE
				? []
				: [
						"HoBo has no price for a single region, and it can’t check where this device is.",
					]),
			PLACEMENT_RECOMMENDATION_BASIS,
		],
		guide:
			input.app === "nod"
				? {
						text: "Nod’s guide to server providers",
						href: "https://nod.n8n.io/docs/deploy/providers/",
					}
				: undefined,
	};
}

export const hostingTerms = ({ now, ...input }: HostingInput) =>
	JSON.stringify([Math.floor(now / DAY), input]);
