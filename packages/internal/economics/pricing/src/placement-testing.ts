import type { BillingRecord } from "./_generated/cue/billing_record/types.js";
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
	moveCost: "0",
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
	moveCost: "0",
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

export const serverInventory = {
	workload: "assistant",
	startDay: 20_000,
	resources: [
		{ name: "server", service: true },
		{ name: "files", service: false },
	],
} as const satisfies PlacementInventory;

const serverTerms = {
	...terms,
	features: ["docker"],
	privateNetwork: false,
	maxServices: 1,
	maxCpuMilli: 2000,
	maxMemoryMib: 4096,
	region: "eu-west",
} satisfies Partial<PlacementCostBook["quotes"]["terms"][number]>;

export const serverCostBook = {
	usage: [
		{
			resource: "server",
			retainedGib: "0",
			backupGib: "0",
			dailyEgressGib: "1",
			dailyBuildMinutes: "0",
		},
		{
			resource: "files",
			retainedGib: "20",
			backupGib: "20",
			dailyEgressGib: "0",
			dailyBuildMinutes: "0",
		},
	],
	quotes: {
		region: "eu-west",
		currency: "USD",
		minorDigits: 2,
		accounts: ["home-lab", "vm-provider"],
		requiredFeatures: ["docker"],
		needsPrivateNetwork: false,
		cpuMilliPerService: 1000,
		memoryMibPerService: 2048,
		maxFirstMonthCost: "10",
		model: { kind: "user-managed-subscription" },
		terms: [
			{
				...serverTerms,
				id: "adopted-server",
				choice: "stay",
				source: "owner-declared-cost",
				account: "home-lab",
				serviceDay: "0.4",
			},
			{
				...serverTerms,
				id: "dedicated-vm",
				choice: "move",
				source: "vm-rates",
				account: "vm-provider",
				serviceDay: "0.2",
				diskGibDay: "0.002",
				backupGibDay: "0.001",
				transferGib: "0.01",
				overlap: "0.4",
			},
		],
	},
} satisfies PlacementCostBook;

const june = {
	billingPeriodStart: "2026-06-01T00:00:00Z",
	billingPeriodEnd: "2026-07-01T00:00:00Z",
} as const;
const july = {
	billingPeriodStart: "2026-07-01T00:00:00Z",
	billingPeriodEnd: "2026-07-31T00:00:00Z",
} as const;
const billed = {
	agreementId: "current-host",
	currency: "USD",
	category: "usage",
	completeness: "complete",
} as const;

export const billingAsOf = "2026-07-16T00:00:00Z";
export const billingRecord = {
	quote: {
		currency: "USD",
		minorDigits: 2,
		window: { start: june.billingPeriodStart, end: june.billingPeriodEnd },
		resources: [
			{ resource: "hosting", amount: "8", stoppedAmount: "0" },
			{ resource: "disk", amount: "1", stoppedAmount: "1" },
		],
		credit: {
			id: "trial",
			granted: "20",
			applied: "8",
			expires: june.billingPeriodEnd,
		},
	},
	period: { start: july.billingPeriodStart, end: july.billingPeriodEnd },
	charges: [
		{
			...billed,
			...june,
			providerChargeId: "hosting-june",
			chargeId: "hosting",
			resourceId: "hosting",
			chargePeriodStart: june.billingPeriodStart,
			chargePeriodEnd: june.billingPeriodEnd,
			billedCostDecimal: "8",
		},
		{
			...billed,
			...june,
			providerChargeId: "disk-june",
			chargeId: "disk",
			resourceId: "disk",
			chargePeriodStart: june.billingPeriodStart,
			chargePeriodEnd: june.billingPeriodEnd,
			billedCostDecimal: "1",
		},
		{
			...billed,
			...june,
			providerChargeId: "trial-june",
			chargeId: "trial",
			creditId: "trial",
			chargePeriodStart: june.billingPeriodStart,
			chargePeriodEnd: june.billingPeriodEnd,
			billedCostDecimal: "-8",
			category: "credit",
		},
		{
			...billed,
			...july,
			providerChargeId: "hosting-july",
			chargeId: "hosting",
			resourceId: "hosting",
			chargePeriodStart: july.billingPeriodStart,
			chargePeriodEnd: "2026-07-16T00:00:00Z",
			billedCostDecimal: "4",
		},
		{
			...billed,
			...july,
			providerChargeId: "disk-july",
			chargeId: "disk",
			resourceId: "disk",
			chargePeriodStart: july.billingPeriodStart,
			chargePeriodEnd: "2026-07-16T00:00:00Z",
			billedCostDecimal: "0.5",
		},
	],
	modelUsage: {
		name: "Nod Usage",
		url: "https://nod.n8n.io/docs/use/spending/",
	},
} satisfies BillingRecord;
