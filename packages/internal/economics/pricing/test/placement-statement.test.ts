import { cloneAsJson } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import {
	type PlacementCostBook,
	parsePlacementCostBook,
	placementSections,
	placementStatement,
} from "../src/placement-statement.js";
import {
	placementCostBook as book,
	placementInventory as inventory,
	placementGolden,
} from "../src/placement-testing.js";

const withQuotes = (
	quotes: Partial<PlacementCostBook["quotes"]>,
): PlacementCostBook => ({ ...book, quotes: { ...book.quotes, ...quotes } });
const text = (statement: ReturnType<typeof placementStatement>) =>
	placementSections(statement).flatMap(({ title, lines }) => [
		title,
		...lines.map(({ label, value }) => `${label}: ${value}`),
	]);

describe("placement statement", () => {
	for (const {
		name,
		startDay,
		maxFirstMonthCost,
		statement,
	} of placementGolden)
		it(`matches the golden ${name} case`, () => {
			expect(
				placementStatement(withQuotes({ maxFirstMonthCost }), {
					...inventory,
					startDay,
				}),
			).toEqual(statement);
		});

	it("separates credit, expiry, retained storage and unknown model cost", () => {
		expect(text(placementStatement(book, inventory))).toEqual([
			"Estimated hosting cost",
			"Current hosting, first month: USD 0.00",
			"First-month limit: USD 5.00",
			"AI model, billed separately: Unknown. Token usage is not declared.",
			"current-host (selected)",
			"First month before credit: USD 8.00",
			"Credit: USD 8.00 of USD 8.00 used, expires 2024-11-03",
			"First month after credit: USD 0.00",
			"Change from current hosting: USD 0.00",
			"Each month once credit ends: USD 8.00",
			"Each month after you stop the app: USD 2.00",
			"Rate source: current-rates, dated 2024-10-04, valid until 2025-01-02, paid by owner",
			"small-host",
			"First month before credit: USD 3.00",
			"Credit: None",
			"First month after credit: USD 3.00",
			"Change from current hosting: USD 3.00",
			"Each month once credit ends: USD 3.00",
			"Each month after you stop the app: USD 0.60",
			"Rate source: small-rates, dated 2024-10-04, valid until 2025-01-02, paid by owner",
		]);
	});

	it("drops every amount when the app or its usage changes", () => {
		const added = placementStatement(book, {
			...inventory,
			resources: [...inventory.resources, { name: "cache", service: false }],
		});
		expect(added).toMatchObject({
			status: "refused",
			reasons: ["missing-usage:cache"],
		});
		expect(added).not.toHaveProperty("options");
		expect(added).not.toHaveProperty("baseline");
		const [web, { backupGib: _backup, ...orders }] = book.usage;
		expect(
			placementStatement({ ...book, usage: [web, orders] }, inventory).reasons,
		).toEqual(["missing-usage:orders:backup-storage"]);
		expect(
			placementStatement(book, {
				...inventory,
				resources: inventory.resources.slice(0, 1),
			}).reasons,
		).toEqual(["unlisted-resource:orders"]);
		expect(
			placementStatement(
				{ ...book, usage: [web, { ...book.usage[1], retainedGib: "100" }] },
				inventory,
			),
		).toMatchObject({ selectedId: null, reasons: ["over-budget"] });
	});

	it("refuses stale, mixed-currency and unpriced quotes without showing them as free", () => {
		const [current, small] = book.quotes.terms;
		const { serviceDay: _rate, ...unpriced } = small;
		for (const [change, reasons, status, detail] of [
			[{ ...small, validUntilDay: 20_000 }, [], "excluded", ["expired-quote"]],
			[{ ...small, currency: "EUR" }, [], "excluded", ["currency"]],
			[
				unpriced,
				["unpriced-hosting"],
				"unpriced",
				["missing-rate:service-day"],
			],
		] as const) {
			const statement = placementStatement(
				withQuotes({ terms: [current, change] }),
				inventory,
			);
			expect(statement.reasons).toEqual(reasons);
			const option =
				"options" in statement
					? statement.options.find(({ id }) => id === "small-host")
					: undefined;
			expect(option).toMatchObject({ status, reasons: detail });
			expect(option).not.toHaveProperty("total");
		}
	});

	it("names plan-based, local and metered model access", () => {
		const line = (model: NonNullable<PlacementCostBook["quotes"]["model"]>) =>
			text(placementStatement(withQuotes({ model }), inventory)).find((entry) =>
				entry.startsWith("AI model"),
			);
		expect(line({ kind: "user-managed-subscription" })).toContain(
			"Billed by your own subscription. Amount unknown.",
		);
		expect(line({ kind: "local" })).toContain("no per-token charge");
		expect(line({ ...book.quotes.model, tokensPerDay: "500000" })).toContain(
			"USD 1.00 a day, from model-rates dated 2024-10-04",
		);
	});

	it("parses a cost book and rejects derived, unknown and ambiguous input", () => {
		expect(parsePlacementCostBook(cloneAsJson(book))).toEqual(book);
		const { quotes, usage } = book;
		const [current, small] = quotes.terms;
		for (const [input, message] of [
			[{ usage, quotes: { ...quotes, services: 9 } }, "quotes.services"],
			[{ usage, quotes, total: "0" }, "total"],
			[{ usage, quotes: { ...quotes, terms: [small] } }, "incumbent"],
			[
				{ usage, quotes: { ...quotes, terms: [current, current] } },
				"Duplicate",
			],
			[{ usage: [{ resource: "web", disk: "1" }], quotes }, "usage"],
			[{ usage: [usage[0], usage[0]], quotes }, "web more than once"],
		] as const)
			expect(() => parsePlacementCostBook(cloneAsJson(input))).toThrow(message);
		expect(() =>
			placementStatement({ ...book, usage: [usage[0], usage[0]] }, inventory),
		).toThrow("web more than once");
		expect(() =>
			placementStatement(book, {
				...inventory,
				resources: [...inventory.resources, inventory.resources[0]],
			}),
		).toThrow("web more than once");
		expect(() =>
			parsePlacementCostBook(
				cloneAsJson({
					usage,
					quotes: {
						...quotes,
						terms: [{ ...current, validUntilDay: 4_294_967_295 }, small],
					},
				}),
			),
		).toThrow("9999-12-31 or earlier");
	});

	it("charges a move for the disk the app keeps", () => {
		const [current, small] = book.quotes.terms;
		const [web, orders] = book.usage;
		const quotes = withQuotes({
			terms: [current, { ...small, transferGib: "0.1" }],
		});
		const move = (retainedGib: string) => {
			const statement = placementStatement(
				{ ...quotes, usage: [web, { ...orders, retainedGib }] },
				inventory,
			);
			return (
				"options" in statement &&
				statement.options.find(({ id }) => id === "small-host")
			);
		};
		expect(move("10")).toMatchObject({ beforeCredit: "4" });
		expect(move("1000")).toMatchObject({ beforeCredit: "162.4" });
	});

	it("explains delayed, foreign and reversed credits", () => {
		const [current, small] = book.quotes.terms;
		const credited = (credit: typeof current.credit & { starts?: number }) =>
			text(
				placementStatement(
					withQuotes({ terms: [{ ...current, credit }, small] }),
					inventory,
				),
			);
		expect(
			credited({ asset: "USD", amount: "8", starts: 20_010, expires: 20_060 }),
		).toContain(
			"Credit: USD 5.33 of USD 8.00 used, starts 2024-10-14, expires 2024-12-03",
		);
		expect(credited({ asset: "EUR", amount: "8", expires: 20_030 })).toContain(
			"credit-currency: current-host has a credit in another currency",
		);
		expect(
			credited({ asset: "USD", amount: "8", starts: 20_030, expires: 20_010 }),
		).toContain(
			"credit-window: current-host has a credit that ends before it starts",
		);
	});

	it("shows a credit that accounts for the whole difference after rounding", () => {
		const [current, small] = book.quotes.terms;
		const statement = placementStatement(
			withQuotes({
				terms: [
					{
						...current,
						serviceDay: "0.0335",
						diskGibDay: "0",
						credit: { asset: "USD", amount: "8", expires: 20_015 },
					},
					small,
				],
			}),
			inventory,
		);
		expect(
			"options" in statement &&
				statement.options.find(({ id }) => id === "current-host"),
		).toMatchObject({
			beforeCredit: "1.01",
			credit: { applied: "0.51" },
			total: "0.5",
		});
	});

	it("marks a paused app as offline and never selects it", () => {
		const statement = placementStatement(
			withQuotes({
				terms: [
					...book.quotes.terms,
					{
						...book.quotes.terms[1],
						id: "keep-data",
						choice: "pause",
						serviceDay: "0",
					},
				],
			}),
			inventory,
		);
		expect(statement).toMatchObject({ selectedId: "current-host" });
		expect(text(statement)).toContain("keep-data (app offline)");
	});
});
