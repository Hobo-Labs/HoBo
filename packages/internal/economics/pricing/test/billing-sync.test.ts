import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	parseApprovedQuote,
	parseFocusBillingRow,
} from "../src/_generated/cue/billing_record/parse.js";
import { isJsonObject, type JsonValue, parseJson } from "../src/json.js";
import {
	type BillingSyncInput,
	fixtureProviderPort,
	runBillingSync,
} from "../src/sync/billing-sync.js";
import {
	createSyntheticProviderCredentials,
	type FocusBillingRow,
} from "../src/sync/provider-port.js";

const JANUARY = {
	periodStart: "2026-01-01T00:00:00Z",
	periodEnd: "2026-01-31T00:00:00Z",
};
const FEBRUARY = {
	periodStart: "2026-01-31T00:00:00Z",
	periodEnd: "2026-02-28T00:00:00Z",
};

const fixture = parseJson(
	readFileSync(
		join(import.meta.dirname, "fixtures/focus-provider-billing.json"),
		"utf8",
	),
);
if (!isJsonObject(fixture)) throw new Error("FOCUS fixture must be an object");

function parseRows(value: JsonValue | undefined): FocusBillingRow[] {
	if (!Array.isArray(value)) throw new Error("fixture row list missing");
	return value.map(parseFocusBillingRow);
}

const rows = {
	onTarget: parseRows(fixture.onTarget),
	fifthOver: parseRows(fixture.fifthOver),
	creditExpired: parseRows(fixture.creditExpired),
	stoppedHalfway: parseRows(fixture.stoppedHalfway),
	stoppedThroughout: parseRows(fixture.stoppedThroughout),
	lateInvoice: parseRows(fixture.lateInvoice),
	adjustment: parseRows(fixture.adjustment),
};
const quote = parseApprovedQuote(fixture.quote);
const { credit, ...withoutCredit } = quote;
if (!credit) throw new Error("fixture quote needs a credit");

type Options = Partial<Omit<BillingSyncInput, "port">>;

function attempt(charges: readonly FocusBillingRow[], options: Options = {}) {
	return runBillingSync({
		syncAt: "2026-03-01T12:00:00Z",
		...JANUARY,
		reservationId: "reservation-1",
		eventId: "evt-reconcile-1",
		quote,
		credentials: createSyntheticProviderCredentials(),
		...options,
		port: fixtureProviderPort(charges),
	});
}

async function sync(charges: readonly FocusBillingRow[], options?: Options) {
	const result = await attempt(charges, options);
	if ("code" in result) throw new Error(`${result.code}: ${result.message}`);
	return result;
}

async function onlyTotal(
	charges: readonly FocusBillingRow[],
	options?: Options,
) {
	const { snapshot } = await sync(charges, options);
	const [window] = snapshot.windows;
	const [total] = window?.totals ?? [];
	if (!total || snapshot.windows.length !== 1 || window?.totals.length !== 1)
		throw new Error("expected one billing period in one currency");
	return total;
}

function charge(
	id: string,
	changes: Partial<FocusBillingRow> = {},
): FocusBillingRow {
	const found = rows.onTarget.find((row) => row.providerChargeId === id);
	if (!found) throw new Error(`missing fixture charge ${id}`);
	return { ...found, ...changes };
}

const resource = (id: string | null) => ({ kind: "resource", id }) as const;
const trial = { kind: "credit", id: "trial" } as const;

it("§12 Phase 5 live billing sync produces dated snapshot and variance against quote", async () => {
	const { snapshot, reconciliation } = await sync(rows.onTarget);
	expect(snapshot).toMatchObject({
		schema: "hobo.pricing.billing-sync.snapshot/v1",
		syncAt: "2026-03-01T12:00:00Z",
		completeness: "complete",
		suppressedChargeIds: [],
	});
	expect(snapshot.snapshotHash).toMatch(/^sha256:[0-9a-f]{64}$/);
	expect(snapshot.imported).toHaveLength(3);
	expect(reconciliation.reconciliationHash).toMatch(/^sha256:[0-9a-f]{64}$/);
	expect(reconciliation.actualCharges).toHaveLength(3);
});

describe("golden bills", () => {
	it.each([
		{
			name: "on target",
			charges: rows.onTarget,
			options: {},
			billed: "1",
			comparison: { quoted: "1", delta: "0", material: false, causes: [] },
		},
		{
			name: "20% over",
			charges: rows.fifthOver,
			options: { quote: withoutCredit },
			billed: "10.8",
			comparison: {
				quoted: "9",
				delta: "1.8",
				material: true,
				causes: [
					{
						code: "usage-changed",
						subject: resource("compute"),
						amount: "1.6",
					},
					{
						code: "usage-or-price-changed",
						subject: resource("disk"),
						amount: "0.2",
					},
				],
			},
		},
		{
			name: "credit expiry in a shorter month",
			charges: rows.creditExpired,
			options: FEBRUARY,
			billed: "8.4",
			comparison: {
				quoted: "0.4",
				delta: "8",
				material: true,
				causes: [{ code: "credit-expired", subject: trial, amount: "8" }],
			},
		},
		{
			name: "a credit used up before it expires",
			charges: rows.creditExpired,
			options: {
				...FEBRUARY,
				quote: {
					...quote,
					credit: { ...credit, granted: "8", expires: "2027-01-01T00:00:00Z" },
				},
			},
			billed: "8.4",
			comparison: {
				quoted: "0.4",
				delta: "8",
				material: true,
				causes: [{ code: "credit-used-up", subject: trial, amount: "8" }],
			},
		},
		{
			name: "disk after a stop halfway through",
			charges: rows.stoppedHalfway,
			options: {
				quote: withoutCredit,
				pauses: [{ from: "2026-01-16T00:00:00Z" }],
			},
			billed: "5",
			comparison: {
				quoted: "9",
				delta: "-4",
				material: true,
				causes: [
					{ code: "app-stopped", subject: resource("compute"), amount: "-4" },
				],
			},
		},
		{
			name: "disk and an unquoted snapshot after a stop",
			charges: rows.stoppedThroughout,
			options: {
				...FEBRUARY,
				quote: withoutCredit,
				pauses: [{ from: "2026-01-16T00:00:00Z" }],
			},
			billed: "1.33",
			comparison: {
				quoted: "8.4",
				delta: "-7.07",
				material: true,
				causes: [
					{
						code: "app-stopped",
						subject: resource("compute"),
						amount: "-7.47",
					},
					{
						code: "billed-after-stop",
						subject: resource("snapshot"),
						amount: "0.4",
					},
				],
			},
		},
		{
			name: "late invoice",
			charges: rows.lateInvoice,
			options: { ...FEBRUARY, quote: withoutCredit },
			billed: "9.9",
			comparison: {
				quoted: "8.4",
				delta: "1.5",
				material: true,
				causes: [
					{ code: "late-invoice", subject: resource("compute"), amount: "1.5" },
				],
			},
		},
		{
			name: "provider adjustment",
			charges: rows.adjustment,
			options: { quote: withoutCredit },
			billed: "8.75",
			comparison: {
				quoted: "9",
				delta: "-0.25",
				material: false,
				causes: [
					{ code: "adjustment", subject: resource("compute"), amount: "-0.25" },
				],
			},
		},
	])("explains $name", async ({ charges, options, billed, comparison }) => {
		const total = await onlyTotal(charges, options);
		expect(total.billed).toBe(billed);
		expect(total.comparison).toEqual({ status: "compared", ...comparison });
	});

	it("compares an invoice that arrives after its period with that period", async () => {
		const early = { ...FEBRUARY, syncAt: "2026-02-10T00:00:00Z" };
		const before = await sync([], early);
		expect(before.snapshot.windows).toMatchObject([
			{ settled: false, totals: [{ billed: null }] },
		]);
		const after = await sync(rows.onTarget, early);
		expect(after.snapshot.windows).toMatchObject([
			{
				window: { start: JANUARY.periodStart },
				settled: true,
				totals: [{ comparison: { status: "compared", delta: "0" } }],
			},
			{
				window: { start: FEBRUARY.periodStart },
				totals: [
					{ comparison: { status: "unknown", reason: "not-billed-yet" } },
				],
			},
		]);
	});
});

describe("grouping", () => {
	it("keeps resources, currencies and credits apart", async () => {
		const { snapshot } = await sync([
			...rows.onTarget,
			charge("compute-jan", {
				providerChargeId: "compute-eur",
				currency: "EUR",
				billedCostDecimal: "0.123",
			}),
		]);
		expect(snapshot.windows[0]?.totals).toMatchObject([
			{
				currency: "USD",
				comparison: { status: "compared", delta: "0" },
				groups: [
					{ resource: "compute", creditId: null, billed: "8" },
					{ resource: "disk", creditId: null, billed: "1" },
					{ resource: null, creditId: "trial", billed: "-8" },
				],
			},
			{
				currency: "EUR",
				billed: "0.123",
				comparison: { status: "unknown", reason: "currency-not-quoted" },
				groups: [{ resource: "compute", chargeIds: ["compute-eur"] }],
			},
		]);
	});

	it("counts one credit across two resources once", async () => {
		const total = await onlyTotal([
			charge("compute-jan"),
			charge("disk-jan"),
			charge("trial-jan", { billedCostDecimal: "-7", resourceId: "compute" }),
			charge("trial-jan", {
				providerChargeId: "trial-disk",
				billedCostDecimal: "-1",
				resourceId: "disk",
			}),
		]);
		expect(total.comparison).toMatchObject({ delta: "0", causes: [] });
		expect(
			total.lines.filter(({ subject }) => subject.kind === "credit"),
		).toEqual([expect.objectContaining({ subject: trial, billed: "-8" })]);
	});

	it.each([
		["price-changed", { billedCostDecimal: "9.60" }],
		["tax", { category: "tax", providerChargeId: "tax-jan" }],
		["unattributed-charge", { resourceId: undefined, providerChargeId: "x" }],
		["not-in-quote", { resourceId: "address", providerChargeId: "x" }],
	] as const)("names %s as a cause", async (code, changes) => {
		const { resourceId: _resource, ...unnamed } = charge("compute-jan");
		const changed = {
			...("resourceId" in changes && changes.resourceId === undefined
				? unnamed
				: charge("compute-jan")),
			...changes,
		};
		const kept = rows.onTarget.filter(
			({ providerChargeId }) => providerChargeId !== changed.providerChargeId,
		);
		const total = await onlyTotal([
			...kept,
			parseFocusBillingRow(JSON.parse(JSON.stringify(changed))),
		]);
		expect(total.comparison).toMatchObject({ causes: [{ code }] });
	});

	it.each([
		["credit-not-applied", "-5"],
		["larger-credit", "-9"],
	] as const)("names %s as a cause", async (code, billedCostDecimal) => {
		const total = await onlyTotal([
			charge("compute-jan"),
			charge("disk-jan"),
			charge("trial-jan", { billedCostDecimal }),
		]);
		expect(total.comparison).toMatchObject({ causes: [{ code }] });
	});
});

describe("unknown amounts", () => {
	it.each([
		{ name: "no bill", charges: [], options: {}, reason: "missing-bill" },
		{
			name: "a resource without a bill",
			charges: [charge("compute-jan"), charge("trial-jan")],
			options: {},
			reason: "missing-bill",
		},
		{
			name: "a bill that stops early",
			charges: [
				charge("compute-jan", { chargePeriodEnd: "2026-01-11T00:00:00Z" }),
				charge("disk-jan"),
				charge("trial-jan"),
			],
			options: {},
			reason: "bill-has-gaps",
		},
		{
			name: "a bill that starts late",
			charges: [
				charge("compute-jan", { chargePeriodStart: "2026-01-20T00:00:00Z" }),
				charge("disk-jan"),
				charge("trial-jan"),
			],
			options: {},
			reason: "bill-has-gaps",
		},
		{
			name: "an open period with only a late invoice",
			charges: [
				charge("compute-jan", {
					chargePeriodStart: "2025-12-01T00:00:00Z",
					chargePeriodEnd: JANUARY.periodStart,
				}),
			],
			options: { syncAt: "2026-01-10T00:00:00Z" },
			reason: "not-billed-yet",
		},
		{
			name: "charges from before the quote started",
			charges: rows.onTarget,
			options: {
				quote: {
					...quote,
					window: {
						start: "2026-01-15T00:00:00Z",
						end: "2026-02-14T00:00:00Z",
					},
				},
			},
			reason: "period-before-quote",
		},
		{
			name: "a yearly charge in a monthly bill",
			charges: [
				...rows.onTarget.slice(1),
				charge("compute-jan", {
					chargePeriodEnd: "2026-12-31T00:00:00Z",
					billedCostDecimal: "96",
				}),
			],
			options: {},
			reason: "charge-crosses-period",
		},
		{
			name: "an open period whose credit is not fully posted",
			charges: [
				charge("compute-jan", {
					chargePeriodEnd: "2026-01-16T00:00:00Z",
					billedCostDecimal: "4",
					consumedQuantity: "360",
				}),
				charge("disk-jan", {
					chargePeriodEnd: "2026-01-16T00:00:00Z",
					billedCostDecimal: "0.5",
				}),
				charge("trial-jan", {
					chargePeriodEnd: "2026-01-11T00:00:00Z",
					billedCostDecimal: "-3",
				}),
			],
			options: { syncAt: "2026-01-17T00:00:00Z" },
			reason: "not-billed-yet",
		},
		{
			name: "a partial row",
			charges: [
				...rows.onTarget.slice(1),
				charge("compute-jan", { completeness: "partial" }),
			],
			options: { allowPartialSnapshot: true },
			reason: "partial-bill",
		},
		{
			name: "charges imported before",
			charges: rows.onTarget,
			options: { knownActualIds: new Set(["disk-jan"]) },
			reason: "prior-charges-missing",
		},
		{
			name: "a period before the quote",
			charges: rows.onTarget,
			options: {
				quote: {
					...quote,
					window: { start: FEBRUARY.periodStart, end: FEBRUARY.periodEnd },
				},
			},
			reason: "period-before-quote",
		},
	] as const)("keeps $name unknown", async ({ charges, options, reason }) => {
		const total = await onlyTotal(charges, options);
		expect(total.comparison).toEqual({ status: "unknown", reason });
	});

	it("scales an open period to the days each resource is billed for", async () => {
		const chargePeriodEnd = "2026-01-16T00:00:00Z";
		const total = await onlyTotal(
			[
				charge("compute-jan", {
					chargePeriodEnd,
					billedCostDecimal: "4",
					consumedQuantity: "360",
				}),
				charge("disk-jan", { billedCostDecimal: "1" }),
				charge("trial-jan", { chargePeriodEnd, billedCostDecimal: "-5" }),
			],
			{ syncAt: "2026-01-17T00:00:00Z" },
		);
		expect(total.comparison).toMatchObject({ quoted: "0", delta: "0" });
	});
});

describe("credit timing", () => {
	const chargePeriodEnd = "2026-01-16T00:00:00Z";
	const halfMonth = [
		charge("compute-jan", {
			chargePeriodEnd,
			billedCostDecimal: "4",
			consumedQuantity: "360",
		}),
		charge("disk-jan", { chargePeriodEnd, billedCostDecimal: "0.5" }),
	];
	const open = { syncAt: "2026-01-17T00:00:00Z" };

	it("expects a small credit to be spent on the first days", async () => {
		const total = await onlyTotal(
			[
				...halfMonth,
				charge("trial-jan", { chargePeriodEnd, billedCostDecimal: "-4" }),
			],
			{
				...open,
				quote: { ...quote, credit: { ...credit, granted: "4", applied: "4" } },
			},
		);
		expect(total.comparison).toMatchObject({ delta: "0", causes: [] });
	});

	it("expects a credit that began after the first month", async () => {
		const total = await onlyTotal(
			[
				...rows.creditExpired,
				charge("trial-jan", {
					providerChargeId: "trial-feb",
					billingPeriodStart: FEBRUARY.periodStart,
					billingPeriodEnd: FEBRUARY.periodEnd,
					chargePeriodStart: FEBRUARY.periodStart,
					chargePeriodEnd: FEBRUARY.periodEnd,
					billedCostDecimal: "-8.4",
				}),
			],
			{
				...FEBRUARY,
				quote: {
					...quote,
					credit: {
						...credit,
						granted: "100",
						applied: "0",
						starts: FEBRUARY.periodStart,
						expires: "2027-01-01T00:00:00Z",
					},
				},
			},
		);
		expect(total.comparison).toMatchObject({ quoted: "0", causes: [] });
	});

	it("keeps a late credit apart from this period's credit", async () => {
		const total = await onlyTotal([
			...rows.onTarget,
			charge("trial-jan", {
				providerChargeId: "trial-dec",
				chargePeriodStart: "2025-12-01T00:00:00Z",
				chargePeriodEnd: "2025-12-31T00:00:00Z",
				billedCostDecimal: "-3",
			}),
		]);
		expect(total.comparison).toMatchObject({
			delta: "-3",
			causes: [{ code: "late-invoice", subject: trial, amount: "-3" }],
		});
	});

	it("does not wait for a credit that has not started", async () => {
		const total = await onlyTotal(halfMonth, {
			...open,
			quote: {
				...quote,
				credit: {
					...credit,
					applied: "0",
					starts: FEBRUARY.periodStart,
					expires: FEBRUARY.periodEnd,
				},
			},
		});
		expect(total.comparison).toMatchObject({ delta: "0", causes: [] });
	});
});

it("imports overlapping billing periods without comparing them", async () => {
	const { snapshot } = await sync([
		charge("compute-jan"),
		charge("disk-jan", { billingPeriodEnd: "2026-01-30T00:00:00Z" }),
	]);
	expect(snapshot.imported).toHaveLength(2);
	expect(snapshot.windows.map(({ totals }) => totals[0]?.comparison)).toEqual([
		{ status: "unknown", reason: "overlapping-periods" },
		{ status: "unknown", reason: "overlapping-periods" },
	]);
});

it("uses the provider's billing period when the sync asks for part of it", async () => {
	const { snapshot } = await sync(rows.onTarget, {
		periodEnd: "2026-01-16T00:00:00Z",
	});
	expect(snapshot.windows).toMatchObject([
		{ window: { end: JANUARY.periodEnd }, totals: [{ billed: "1" }] },
	]);
});

it("reports the rest of a period that the last bill only touches", async () => {
	const { snapshot } = await sync(rows.onTarget, {
		periodStart: "2026-01-30T00:00:00Z",
		periodEnd: FEBRUARY.periodEnd,
	});
	expect(snapshot.windows).toMatchObject([
		{ totals: [{ billed: "1", comparison: { delta: "0" } }] },
		{
			window: { start: FEBRUARY.periodStart, end: FEBRUARY.periodEnd },
			totals: [{ billed: null, comparison: { reason: "missing-bill" } }],
		},
	]);
});

it("names charges for days a quoted resource was stopped", async () => {
	const total = await onlyTotal([charge("compute-jan"), charge("disk-jan")], {
		quote: withoutCredit,
		pauses: [{ from: "2026-01-16T00:00:00Z" }],
	});
	expect(total.comparison).toMatchObject({
		delta: "0",
		causes: [
			{ code: "app-stopped", amount: "-4" },
			{ code: "billed-after-stop", amount: "4" },
		],
	});
});

it("reads a negative zero as zero", async () => {
	const total = await onlyTotal(
		[
			charge("compute-jan"),
			charge("disk-jan"),
			charge("trial-jan", { billedCostDecimal: "-0.00" }),
		],
		{ quote: withoutCredit },
	);
	expect(total).toMatchObject({ billed: "9", comparison: { delta: "0" } });
});

describe("duplicates", () => {
	it.each([
		[0, 1],
		[1, 0],
	])(
		"keeps the complete copy of a partial row in order %i, %i",
		async (...order) => {
			const copies = [
				charge("disk-jan"),
				charge("disk-jan", { completeness: "partial" }),
			];
			const { snapshot } = await sync(
				[
					...order.flatMap((index) => copies[index] ?? []),
					charge("compute-jan"),
					charge("trial-jan"),
				],
				{ allowPartialSnapshot: true },
			);
			expect(snapshot.imported).toHaveLength(3);
			expect(snapshot.windows[0]?.totals[0]?.comparison).toMatchObject({
				delta: "0",
			});
		},
	);

	it("gives one hash whatever order the provider returns its rows in", async () => {
		const [first, second] = await Promise.all(
			[rows.stoppedThroughout, [...rows.stoppedThroughout].reverse()].map(
				(charges) => sync(charges),
			),
		);
		expect(first?.snapshot.snapshotHash).toBe(second?.snapshot.snapshotHash);
	});

	it("refuses one charge id with two usage quantities", async () => {
		expect(
			await attempt([
				charge("compute-jan"),
				charge("compute-jan", { consumedQuantity: "864" }),
			]),
		).toMatchObject({ code: "DUPLICATE_PROVIDER_CHARGE" });
	});

	it("§12 Phase 5 dedupes provider charge ids and appends reconciliation hash", async () => {
		const { snapshot, reconciliation } = await sync(
			[...rows.onTarget, charge("disk-jan")],
			{ knownActualIds: new Set(["compute-jan"]) },
		);
		expect(snapshot.suppressedChargeIds).toEqual(["compute-jan", "disk-jan"]);
		expect(reconciliation.actualCharges.map(({ id }) => id)).toEqual([
			"disk-jan",
			"trial-jan",
		]);
	});

	it("§12 Phase 5 refuses one provider charge id billed twice with different amounts in one fetch", async () => {
		expect(
			await attempt([
				charge("disk-jan"),
				charge("disk-jan", { billedCostDecimal: "9.99" }),
			]),
		).toMatchObject({ code: "DUPLICATE_PROVIDER_CHARGE" });
	});
});

it("§12 Phase 5 fails closed on incomplete provider billing data", async () => {
	expect(
		await attempt([charge("disk-jan", { completeness: "partial" })]),
	).toMatchObject({ code: "INCOMPLETE_PROVIDER_BILLING" });
});

it.each([
	[
		"more applied credit than was granted",
		rows.onTarget,
		{ quote: { ...quote, credit: { ...credit, granted: "7" } } },
	],
	[
		"a charge that ends before it starts",
		[charge("disk-jan", { chargePeriodEnd: "2025-12-31T00:00:00Z" })],
		{},
	],
	[
		"a credit id on a usage charge",
		[charge("disk-jan", { creditId: "trial" })],
		{},
	],
	[
		"a quantity without a unit",
		[charge("disk-jan", { consumedQuantity: "1" })],
		{},
	],
	["a threshold above 100%", rows.onTarget, { varianceThresholdBps: 10_001 }],
	[
		"overlapping pauses",
		rows.onTarget,
		{ pauses: [{ from: JANUARY.periodStart }, { from: FEBRUARY.periodStart }] },
	],
] as const)("refuses %s", async (_name, charges, options) => {
	expect(await attempt(charges, options)).toMatchObject({
		code: "INVALID_SYNC_INPUT",
	});
});

it.each([
	["8.75", 1_000, "0.25", false],
	["8", 1_250, "1", false],
	["8", 1_249, "1", true],
	["8.996", 0, "0", false],
] as const)(
	"compares a quote of %s using a %i bps threshold and minor units",
	async (amount, varianceThresholdBps, delta, material) => {
		const total = await onlyTotal(
			[charge("disk-jan", { billedCostDecimal: "9" })],
			{
				varianceThresholdBps,
				quote: {
					...withoutCredit,
					resources: [{ resource: "disk", amount, stoppedAmount: "0" }],
				},
			},
		);
		expect(total.comparison).toMatchObject({ delta, material });
	},
);

it("makes the causes add up to the variance", async () => {
	const mills = fc
		.integer({ min: 1, max: 999_999 })
		.map((thousandths) => (thousandths / 1000).toFixed(3));
	await fc.assert(
		fc.asyncProperty(mills, mills, mills, mills, async (a, b, c, d) => {
			const total = await onlyTotal([
				charge("compute-jan", { billedCostDecimal: a }),
				charge("disk-jan", { billedCostDecimal: b }),
				charge("trial-jan", { billedCostDecimal: `-${c}` }),
				charge("disk-jan", {
					providerChargeId: "refund",
					category: "adjustment",
					billedCostDecimal: `-${d}`,
				}),
			]);
			if (total.comparison.status !== "compared") throw new Error("unknown");
			const hundredths = (value: string) => Math.round(Number(value) * 100);
			expect(
				total.comparison.causes.reduce(
					(sum, { amount }) => sum + hundredths(amount),
					0,
				),
			).toBe(hundredths(total.comparison.delta));
		}),
		{ numRuns: 50 },
	);
});
