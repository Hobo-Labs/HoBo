import type {
	PlacementCostBook,
	PlacementInventory,
	PlacementStatement,
} from "./placement-statement.js";

const terms = {
	region: "west",
	currency: "USD",
	payer: "owner",
	quotedDay: 20_000,
	validUntilDay: 20_090,
	account: "owner",
	features: ["sql"],
	privateNetwork: true,
	maxServices: 2,
	maxCpuMilli: 1000,
	maxMemoryMib: 512,
	diskGibDay: "0",
	backupGibDay: "0",
	egressGib: "0",
	buildMinute: "0",
} satisfies Partial<PlacementCostBook["quotes"]["terms"][number]>;

export const placementInventory = {
	workload: "golden-shop",
	startDay: 20_000,
	resources: [
		{ name: "web", service: true },
		{ name: "orders", service: false },
	],
} as const satisfies PlacementInventory;

export const placementCostBook = {
	usage: [
		{
			resource: "web",
			retainedGib: "0",
			backupGib: "0",
			dailyEgressGib: "1",
			dailyBuildMinutes: "2",
		},
		{
			resource: "orders",
			retainedGib: "10",
			backupGib: "0",
			dailyEgressGib: "0",
			dailyBuildMinutes: "0",
		},
	] as const,
	quotes: {
		region: "west",
		currency: "USD",
		minorDigits: 2,
		accounts: ["owner"],
		requiredFeatures: ["sql"],
		needsPrivateNetwork: true,
		cpuMilliPerService: 500,
		memoryMibPerService: 256,
		maxFirstMonthCost: "5",
		model: {
			kind: "metered",
			source: "model-rates",
			currency: "USD",
			quotedDay: 20_000,
			validUntilDay: 20_090,
			pricePerToken: "0.000002",
		},
		terms: [
			{
				...terms,
				id: "current-host",
				choice: "stay",
				source: "current-rates",
				serviceDay: "0.2",
				diskGibDay: "0.006666666667",
				credit: { asset: "USD", amount: "8", expires: 20_030 },
			},
			{
				...terms,
				id: "small-host",
				choice: "move",
				source: "small-rates",
				serviceDay: "0.08",
				diskGibDay: "0.002",
				transferGib: "0",
				overlap: "0",
			},
		],
	},
} satisfies PlacementCostBook;

const model = {
	kind: "metered",
	source: "model-rates",
	currency: "USD",
	quotedDay: 20_000,
	validUntilDay: 20_090,
	reason: "missing-model-usage",
} as const;
const context = {
	payer: "owner",
	quotedDay: 20_000,
	validUntilDay: 20_090,
	status: "estimated",
} as const;
const smallHost = {
	...context,
	id: "small-host",
	choice: "move",
	source: "small-rates",
	beforeCredit: "3",
	credit: null,
	total: "3",
	monthlyAfterCredit: "3",
	monthlyAfterStop: "0.6",
} as const;
const currentHost = {
	...context,
	id: "current-host",
	choice: "stay",
	source: "current-rates",
	beforeCredit: "8",
	changeFromBaseline: "0",
	monthlyAfterCredit: "8",
	monthlyAfterStop: "2",
} as const;
const shared = {
	workload: "golden-shop",
	resources: ["web", "orders"],
	currency: "USD",
	minorDigits: 2,
	model,
};

export const placementGolden: readonly {
	readonly name: string;
	readonly startDay: number;
	readonly maxFirstMonthCost: string;
	readonly statement: PlacementStatement;
}[] = [
	{
		name: "credited",
		startDay: 20_000,
		maxFirstMonthCost: "5",
		statement: {
			...shared,
			startDay: 20_000,
			status: "priced",
			reasons: [],
			limit: "5",
			selectedId: "current-host",
			baseline: "0",
			options: [
				{
					...currentHost,
					credit: {
						applied: "8",
						granted: "8",
						startsDay: null,
						expiresDay: 20_030,
					},
					total: "0",
				},
				{ ...smallHost, changeFromBaseline: "3" },
			],
		},
	},
	{
		name: "credit-expired",
		startDay: 20_030,
		maxFirstMonthCost: "5",
		statement: {
			...shared,
			startDay: 20_030,
			status: "priced",
			reasons: [],
			limit: "5",
			selectedId: "small-host",
			baseline: "8",
			options: [
				{
					...currentHost,
					credit: {
						applied: "0",
						granted: "8",
						startsDay: null,
						expiresDay: 20_030,
					},
					total: "8",
				},
				{ ...smallHost, changeFromBaseline: "-5" },
			],
		},
	},
	{
		name: "over-budget",
		startDay: 20_030,
		maxFirstMonthCost: "2",
		statement: {
			...shared,
			startDay: 20_030,
			status: "refused",
			reasons: ["over-budget"],
			limit: "2",
			selectedId: null,
			baseline: "8",
			options: [
				{
					...currentHost,
					credit: {
						applied: "0",
						granted: "8",
						startsDay: null,
						expiresDay: 20_030,
					},
					total: "8",
				},
				{ ...smallHost, changeFromBaseline: "-5" },
			],
		},
	},
];
