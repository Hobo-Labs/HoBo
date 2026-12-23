import { cloneAsJson } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import type { BillingRecord } from "../src/_generated/cue/billing_record/types.js";
import {
	billingSections,
	billingStatement,
	parseBillingRecord,
} from "../src/billing-statement.js";
import {
	placementQuote,
	placementStatement,
} from "../src/placement-statement.js";
import {
	billingAsOf,
	billingRecord,
	placementCostBook,
	placementInventory,
} from "../src/placement-testing.js";

function sections(changes: Partial<BillingRecord> = {}, asOf = billingAsOf) {
	const record = parseBillingRecord(
		cloneAsJson({ ...billingRecord, ...changes }),
	);
	return Object.fromEntries(
		billingSections(billingStatement(record, { asOf })).map(
			({ title, lines }) => [
				title,
				lines.map(({ label, value }) => `${label}: ${value}`),
			],
		),
	);
}

describe("owner billing statement", () => {
	it("separates the projection, actual charges, unsettled items and one renewal warning", () => {
		expect(sections()).toMatchInlineSnapshot(`
			{
			  "AI model, billed separately": [
			    "Nod Usage: Unknown here. See https://nod.n8n.io/docs/use/spending/",
			  ],
			  "Actual charges to date": [
			    "2026-06-01 to 2026-07-01, USD: USD 1.00 billed, USD 1.00 quoted for the same days, the same as the quote",
			    "2026-07-01 to 2026-07-31, USD: USD 4.50 billed, USD 0.00 quoted for the same days, USD 4.50 above the quote, more than the 10% threshold",
			    "Credit trial +USD 4.50: the credit expired",
			  ],
			  "Monthly projection": [
			    "Next 30 days, app running, before credit: USD 9.00",
			    "Credit that still applies: USD 0.00",
			    "Next 30 days, app running, after credit: USD 9.00",
			    "Next 30 days, app stopped: USD 1.00",
			    "Basis: The quote you approved, not your bills. Your bills can differ.",
			  ],
			  "Not settled": [
			    "2026-07-01 to 2026-07-31: The billing period is still open, so amounts can change",
			  ],
			  "Renewal": [
			    "Warning: Hosting renews on 2026-07-31 for an estimated USD 9.00. Credit trial expired 2026-07-01.",
			    "Stop: Stopping the app still costs an estimated USD 1.00 for kept storage.",
			    "Change: Compare other hosting before you renew.",
			    "Automatic action: None. This warning does not stop the app or change its host.",
			  ],
			}
		`);
	});

	it("says nothing is known when no bill arrived", () => {
		const view = sections({ charges: [] });
		expect(view["Actual charges to date"]).toEqual([
			"2026-07-01 to 2026-07-31, USD: Unknown. No comparison: not billed yet.",
		]);
		expect(view["Monthly projection"]).toEqual(
			sections()["Monthly projection"],
		);
		expect(JSON.stringify(view)).not.toMatch(/sav(e|ing)/iu);
	});

	it("renews at the stopped cost while the app is stopped", () => {
		const view = sections({ pauses: [{ from: "2026-07-10T00:00:00Z" }] });
		expect(view.Renewal?.[0]).toBe(
			"Warning: Hosting renews on 2026-07-31 for an estimated USD 1.00. The app is stopped for 30 of the next 30 days. Credit trial expired 2026-07-01.",
		);
		const resumed = sections({
			pauses: [{ from: "2026-07-10T00:00:00Z", until: "2026-08-02T00:00:00Z" }],
		});
		expect(resumed.Renewal?.[0]).toContain(
			"an estimated USD 8.47. The app is stopped for 2 of the next 30 days.",
		);
	});

	it.each([
		["2026-12-31T00:00:00Z", "8", "8", "0", "9", "is used up by then"],
		["2026-12-31T00:00:00Z", "100", "8", "9", "0", "expires 2026-12-31"],
		["2026-08-15T00:00:00Z", "100", "8", "4.5", "4.5", "expires 2026-08-15"],
		["2026-07-01T00:00:00Z", "100", "8", "0", "9", "expired 2026-07-01"],
	])(
		"projects a credit that ends %s with %s granted",
		(expires, granted, applied, credit, afterCredit, note) => {
			const statement = billingStatement(
				{
					...billingRecord,
					quote: {
						...billingRecord.quote,
						credit: { id: "trial", granted, applied, expires },
					},
				},
				{ asOf: billingAsOf },
			);
			expect(statement.projection).toMatchObject({
				credit: { applied: credit },
				afterCredit,
			});
			expect(
				billingSections(statement).find(({ title }) => title === "Renewal")
					?.lines[0]?.value,
			).toContain(`Credit trial ${note}`);
		},
	);

	it("does not guess a renewal date after the billing period ends", () => {
		expect(sections({}, "2026-08-02T00:00:00Z").Renewal?.[0]).toMatch(
			/renewal date is unknown/u,
		);
	});
});

describe("approved quote", () => {
	it.each(["current-host", "small-host"])(
		"carries the plan's estimate for %s into the bill comparison",
		(id) => {
			const quote = placementQuote(placementCostBook, placementInventory, id);
			const statement = placementStatement(
				placementCostBook,
				placementInventory,
			);
			const option =
				"options" in statement
					? statement.options.find((item) => item.id === id)
					: undefined;
			if (option?.status !== "estimated") throw new Error("not estimated");
			const { projection } = billingStatement(
				{ ...billingRecord, quote, charges: [] },
				{ asOf: billingAsOf },
			);
			expect(projection.beforeCredit).toBe(option.monthlyAfterCredit);
			expect(projection.afterStop).toBe(option.monthlyAfterStop);
			expect(quote.credit).toEqual(
				option.credit
					? {
							id,
							granted: option.credit.granted,
							applied: option.credit.applied,
							expires: "2024-11-03T00:00:00Z",
						}
					: undefined,
			);
		},
	);

	it("never applies more credit than was granted", () => {
		const [stay, move] = placementCostBook.quotes.terms;
		if (!stay?.credit || !move) throw new Error("fixture terms missing");
		const { credit } = placementQuote(
			{
				...placementCostBook,
				quotes: {
					...placementCostBook.quotes,
					terms: [
						{ ...stay, credit: { ...stay.credit, amount: "2.006" } },
						move,
					],
				},
			},
			placementInventory,
			"current-host",
		);
		expect(credit).toMatchObject({ granted: "2.006", applied: "2.006" });
	});

	it("bills a move once", () => {
		const [stay, move] = placementCostBook.quotes.terms;
		const quote = placementQuote(
			{
				...placementCostBook,
				quotes: {
					...placementCostBook.quotes,
					terms: [stay, { ...move, transferGib: "0.1", overlap: "1" }],
				},
			},
			placementInventory,
			"small-host",
		);
		expect(quote.resources).toContainEqual({
			resource: "move",
			amount: "2",
			stoppedAmount: "0",
			once: true,
		});
	});

	it("refuses to approve an option without a complete estimate", () => {
		expect(() =>
			placementQuote(placementCostBook, placementInventory, "absent"),
		).toThrow("absent has no complete estimate to approve");
	});
});
