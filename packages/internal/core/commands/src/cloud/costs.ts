import { readFile } from "node:fs/promises";
import path from "node:path";
import type { HoboManifest } from "@hobo/bindles";
import {
	PLACEMENT_ASSUMPTIONS,
	type PlacementStatement,
	parsePlacementCostBook,
	placementMoney,
	placementSections,
	placementStatement,
} from "@hobo/economics-pricing/placement-statement";
import { deploymentIdFor } from "./manifest.js";

export const COST_BOOK_FILE = "hobo.costs.json";
const DAY = 86_400_000;

async function readCostBook(projectDir: string): Promise<string | undefined> {
	try {
		return await readFile(path.join(projectDir, COST_BOOK_FILE), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return undefined;
		throw error;
	}
}

export async function projectCosts(
	projectDir: string,
	bindle: HoboManifest,
	{ now, region }: { readonly now: number; readonly region?: string },
): Promise<PlacementStatement | undefined> {
	const text = await readCostBook(projectDir);
	if (text === undefined) return undefined;
	const book = parsePlacementCostBook(JSON.parse(text));
	return placementStatement(
		{
			...book,
			quotes: { ...book.quotes, region: region ?? book.quotes.region },
		},
		{
			workload: deploymentIdFor(projectDir),
			startDay: Math.floor(now / DAY),
			resources: Object.entries(bindle.value.resources).map(
				([name, { type }]) => ({ name, service: type !== "data.v1" }),
			),
		},
	);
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
		...placementSections(statement).flatMap(({ title, lines }) => [
			"",
			title,
			...lines.map(({ label, value }) => `  ${label}: ${value}`),
		]),
		...("options" in statement ? ["", ...PLACEMENT_ASSUMPTIONS] : []),
	].join("\n");
}
