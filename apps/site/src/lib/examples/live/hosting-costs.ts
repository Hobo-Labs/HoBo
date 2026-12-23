import {
	PLACEMENT_ASSUMPTIONS,
	type PlacementCostBook,
	type PlacementInventory,
	type PlacementSection,
	type PlacementStatement,
	placementSections,
	placementStatement,
} from "@hobo/economics-pricing/placement-statement";
import type { Place } from "./pool.js";
import { type App, PROVIDERS, type Provider } from "./types.js";

const DAY = 86_400_000;
const QUOTED_DAY = Date.parse("2026-12-23") / DAY;
const VALID_DAYS = 90;
const SUPPORT = "support for this app";
const ROUTED = "permission to route here";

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
	readonly now: number;
};
type Terms = PlacementCostBook["quotes"]["terms"][number];

export function hostingCosts({
	app,
	resources,
	places,
	local,
	model,
	now,
}: HostingInput) {
	const startDay = Math.floor(now / DAY);
	const common = {
		region: "any",
		currency: "USD",
		payer: "you",
		account: "you",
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
		id: "This browser",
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
					choice: "move",
					source: PROVIDERS[place].pricing,
					transferGib: "0",
					overlap: "0",
				})),
	);
	const names = new Set(resources.map(({ name }) => name));
	return placementStatement(
		{
			usage: usage.filter(({ resource }) => names.has(resource)),
			quotes: {
				region: "any",
				currency: "USD",
				minorDigits: 2,
				accounts: ["you"],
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

function planFee(option: CostView["options"][number]) {
	if (!paidPlans.has(option.title)) return option;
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

export function hostingView(input: HostingInput): CostView {
	const view = costView(hostingCosts(input), [
		"Assumes 0.01 GiB of visits a day and almost no saved data, which fits each plan’s included allowance.",
	]);
	const options = view.options.map(planFee);
	if (input.model) return { ...view, options };
	return {
		...view,
		options,
		summary: {
			...view.summary,
			lines: view.summary.lines.filter(
				({ label }) => !label.startsWith("AI model"),
			),
		},
	};
}
