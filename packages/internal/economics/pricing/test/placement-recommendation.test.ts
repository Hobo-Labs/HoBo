import { describe, expect, it } from "vitest";
import {
	type PlacementRemedy,
	placementRecommendation,
	placementRecommendationView,
} from "../src/placement-recommendation.js";
import type { PlacementCostBook } from "../src/placement-statement.js";
import {
	placementCostBook,
	placementGolden,
	placementInventory,
	serverCostBook,
	serverInventory,
} from "../src/placement-testing.js";

const server = (
	quotes: Partial<PlacementCostBook["quotes"]>,
	startDay = serverInventory.startDay,
) =>
	placementRecommendation(
		{ ...serverCostBook, quotes: { ...serverCostBook.quotes, ...quotes } },
		{ ...serverInventory, startDay },
	);
const text = (result: ReturnType<typeof placementRecommendation>) => {
	const { summary, model, details, remedies } =
		placementRecommendationView(result);
	return [
		summary.title,
		...[...summary.lines, ...(model ? [model] : [])].map(
			({ label, value }) => `${label}: ${value}`,
		),
		...(details
			? [
					details.title,
					...details.lines.map(({ label, value }) => `${label}: ${value}`),
				]
			: []),
		...remedies,
	];
};

describe("placement recommendation", () => {
	it("compares a dedicated VM with an adopted server", () => {
		expect(text(server({}))).toEqual([
			"Recommended: move to new hosting",
			"Estimated cost a month: USD 8.40 first, then USD 7.80",
			"Who pays: owner",
			"Region: eu-west",
			"Account: vm-provider",
			"Data kept after a stop: 40 GiB",
			"Cost a month after a stop: USD 1.80",
			"Price expires: 2025-01-02",
			"AI model, billed separately: Billed by your own subscription. Amount unknown.",
			"Provider, resources and move",
			"Provider: dedicated-vm",
			"Resources: server, files",
			"Move: Copy 20 GiB once, USD 0.60",
			"Over your limit: adopted-server",
		]);
	});

	it("keeps the adopted server when only its account is listed", () => {
		const result = server({ accounts: ["home-lab"], maxFirstMonthCost: "12" });
		expect(result.plan).toMatchObject({
			id: "adopted-server",
			firstMonth: "12",
			laterMonth: "12",
			movedGib: "0",
		});
		expect(text(result)).toContain("Move: Nothing to move");
		expect(result.overLimitIds).toEqual([]);
	});

	it("says what to change when no plan fits", () => {
		const cases: readonly (readonly [
			Partial<PlacementCostBook["quotes"]>,
			string,
			readonly PlacementRemedy[],
		])[] = [
			[
				{ maxFirstMonthCost: "2" },
				"over-budget",
				[{ kind: "raise-limit", amount: "8.4" }],
			],
			[
				{ region: "us-east" },
				"no-compatible-hosting",
				[
					{
						kind: "change-region",
						region: "eu-west",
						ids: ["adopted-server", "dedicated-vm"],
					},
				],
			],
			[
				{ accounts: [] },
				"no-compatible-hosting",
				[
					{ kind: "add-account", account: "home-lab", ids: ["adopted-server"] },
					{
						kind: "add-account",
						account: "vm-provider",
						ids: ["dedicated-vm"],
					},
				],
			],
		];
		for (const [change, reason, remedies] of cases) {
			const result = server(change);
			expect(result).toMatchObject({
				plan: null,
				remedies,
				statement: { reasons: [reason] },
			});
			expect(text(result)[0]).toBe("No plan fits yet");
		}
		expect(text(server({ maxFirstMonthCost: "2" }))).toContain(
			"Raise the first-month limit to USD 8.40. That is the lowest estimate.",
		);
	});

	it("does not suggest one change when an option fails for several reasons", () => {
		expect(
			server({ region: "us-east", accounts: ["home-lab"] }).remedies,
		).toEqual([
			{ kind: "change-region", region: "eu-west", ids: ["adopted-server"] },
		]);
	});

	it("asks for a current price after a quote expires and for a missing rate", () => {
		expect(server({}, 20_090).remedies).toEqual([
			{ kind: "refresh-quote", ids: ["adopted-server", "dedicated-vm"] },
		]);
		const [stay, move] = serverCostBook.quotes.terms;
		if (!stay || !move) throw new Error("missing fixture terms");
		const { overlap: _overlap, ...unpriced } = move;
		const result = server({ terms: [stay, unpriced] });
		expect(result.plan).toBeNull();
		expect(result.remedies).toEqual([
			{ kind: "complete-rates", ids: ["dedicated-vm"] },
		]);
	});

	it("offers only the changes that can unblock a missing price", () => {
		const [stay, move] = serverCostBook.quotes.terms;
		if (!stay || !move) throw new Error("missing fixture terms");
		const credit = { asset: "USD", amount: "8", expires: 20_010 };
		const blocked = (terms: PlacementCostBook["quotes"]["terms"]) =>
			server({ accounts: ["vm-provider"], terms }).remedies;
		expect(
			blocked([stay, { ...move, credit: { ...credit, starts: 20_020 } }]),
		).toEqual([{ kind: "fix-credit", ids: ["dedicated-vm"] }]);
		const { overlap: _overlap, ...unpriced } = move;
		expect(blocked([stay, unpriced])).toEqual([
			{ kind: "complete-rates", ids: ["dedicated-vm"] },
		]);
		const { maxFirstMonthCost: _limit, ...open } = serverCostBook.quotes;
		expect(
			placementRecommendation(
				{ ...serverCostBook, quotes: { ...open, region: "us-east" } },
				serverInventory,
			).remedies,
		).toEqual([
			{
				kind: "change-region",
				region: "eu-west",
				ids: ["adopted-server", "dedicated-vm"],
			},
		]);
	});

	it("keeps the move cost and credit exact in whole units", () => {
		const [stay, move] = serverCostBook.quotes.terms;
		if (!stay || !move) throw new Error("missing fixture terms");
		const shown = (expires: number) =>
			text(
				server({
					accounts: ["vm-provider"],
					minorDigits: 0,
					terms: [
						stay,
						{ ...move, credit: { asset: "USD", amount: "8", expires } },
					],
				}),
			);
		expect(shown(20_060)).toEqual(
			expect.arrayContaining([
				"Estimated cost a month: USD 1 first, then up to USD 8",
				"Move: Copy 20 GiB once, USD 1",
			]),
		);
		expect(shown(20_000)).toContainEqual(
			expect.stringMatching(/^Credit: USD 0 of USD 8 used, expired /u),
		);
	});

	it("needs a limit before it recommends a plan", () => {
		const { maxFirstMonthCost: _limit, ...quotes } = serverCostBook.quotes;
		expect(
			text(
				placementRecommendation({ ...serverCostBook, quotes }, serverInventory),
			),
		).toEqual([
			"No recommendation yet",
			"AI model, billed separately: Billed by your own subscription. Amount unknown.",
			"Set a first-month limit to get a recommendation.",
		]);
	});

	it("gives no amount for an app with undeclared usage", () => {
		const result = placementRecommendation(serverCostBook, {
			...serverInventory,
			resources: [
				...serverInventory.resources,
				{ name: "cache", service: false },
			],
		});
		expect(text(result)).toEqual([
			"No plan fits yet",
			"missing-usage:cache: Usage is not declared for cache.",
		]);
	});

	it("follows the credit and the limit in the shared statements", () => {
		const shown = placementGolden.map(({ startDay, maxFirstMonthCost }) => {
			const { plan, remedies } = placementRecommendation(
				{
					...placementCostBook,
					quotes: { ...placementCostBook.quotes, maxFirstMonthCost },
				},
				{ ...placementInventory, startDay },
			);
			return (
				(plan && {
					id: plan.id,
					first: plan.firstMonth,
					later: plan.laterMonth,
					credit: plan.credit?.expiresDay ?? null,
				}) ??
				remedies
			);
		});
		expect(shown).toEqual([
			{ id: "current-host", first: "0", later: "8", credit: 20_030 },
			{ id: "small-host", first: "3", later: "3", credit: null },
			[{ kind: "raise-limit", amount: "3" }],
		]);
	});
});
