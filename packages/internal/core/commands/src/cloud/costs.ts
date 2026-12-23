import { readFile } from "node:fs/promises";
import path from "node:path";
import type { HoboManifest } from "@hobo/bindles";
import {
	PLACEMENT_ASSUMPTIONS,
	type PlacementSection,
	type PlacementStatement,
	parsePlacementCostBook,
	placementMoney,
	placementQuote,
	placementSections,
	placementStatement,
} from "@hobo/economics-pricing/placement-statement";
import { deploymentIdFor } from "./manifest.js";

export const COST_BOOK_FILE = "hobo.costs.json";
const DAY = 86_400_000;

export async function readProjectFile(
	projectDir: string,
	file: string,
): Promise<string | undefined> {
	try {
		return await readFile(path.join(projectDir, file), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return undefined;
		throw error;
	}
}

type CostOptions = { readonly now: number; readonly region?: string };

export async function projectCostsAndQuotes(
	projectDir: string,
	bindle: HoboManifest,
	{ now, region }: CostOptions,
): Promise<
	| {
			readonly statement: PlacementStatement;
			readonly quotes: Readonly<
				Record<string, ReturnType<typeof placementQuote>>
			>;
	  }
	| undefined
> {
	const text = await readProjectFile(projectDir, COST_BOOK_FILE);
	if (text === undefined) return undefined;
	const parsed = parsePlacementCostBook(JSON.parse(text));
	const book = {
		...parsed,
		quotes: { ...parsed.quotes, region: region ?? parsed.quotes.region },
	};
	const inventory = {
		workload: deploymentIdFor(projectDir),
		startDay: Math.floor(now / DAY),
		resources: Object.entries(bindle.value.resources).map(
			([name, { type }]) => ({ name, service: type !== "data.v1" }),
		),
	};
	const statement = placementStatement(book, inventory);
	const options = "options" in statement ? statement.options : [];
	return {
		statement,
		quotes: Object.fromEntries(
			options
				.filter(({ status }) => status === "estimated")
				.map(({ id }) => [id, placementQuote(book, inventory, id)]),
		),
	};
}

export async function projectCosts(
	projectDir: string,
	bindle: HoboManifest,
	options: CostOptions,
): Promise<PlacementStatement | undefined> {
	return (await projectCostsAndQuotes(projectDir, bindle, options))?.statement;
}

export function sectionLines(sections: readonly PlacementSection[]): string {
	return sections
		.flatMap(({ title, lines }) => [
			"",
			title,
			...lines.map(({ label, value }) => `  ${label}: ${value}`),
		])
		.join("\n");
}

export function monthlyCostAfterCredit(
	statement: PlacementStatement,
): string | undefined {
	if (statement.status !== "priced") return undefined;
	const selected = statement.options.find(
		({ id }) => id === statement.selectedId,
	);
	return selected?.status === "estimated"
		? placementMoney(
				statement.currency,
				statement.minorDigits,
				selected.monthlyAfterCredit,
			)
		: undefined;
}

export function costLines(statement: PlacementStatement): string {
	return [
		sectionLines(placementSections(statement)),
		...("options" in statement ? ["", ...PLACEMENT_ASSUMPTIONS] : []),
	].join("\n");
}
