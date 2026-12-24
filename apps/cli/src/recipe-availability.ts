import type { SelectionCandidate } from "@hobo/manifest-profiles";
import type { RecipeTerms } from "@hobo/manifest-recipes";
import { CATALOG_GAPS, FIRST_PARTY_CANDIDATES } from "./first-party-catalog.js";

export interface RecipeUnavailableReason {
	readonly productDefinitionId: string;
	readonly providerId: string;
	readonly detail: string;
}

export function recipeUnavailableReasons(
	recipe: Pick<RecipeTerms, "yards" | "placements">,
	catalog: readonly SelectionCandidate[] = FIRST_PARTY_CANDIDATES,
): readonly RecipeUnavailableReason[] {
	const runnable = new Set(
		catalog
			.filter((candidate) => candidate.hasRegisteredDriver)
			.map((candidate) => candidate.definitionId),
	);
	const missing = new Map<string, string>();
	for (const { productDefinitionId, yardId } of recipe.placements)
		if (!runnable.has(productDefinitionId))
			missing.set(
				productDefinitionId,
				recipe.yards.find((yard) => yard.yardId === yardId)?.providerId ??
					"unknown",
			);
	return [...missing]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([productDefinitionId, providerId]) => ({
			productDefinitionId,
			providerId,
			detail:
				CATALOG_GAPS.find((gap) => gap.providerId === providerId)?.detail ??
				`HoBo's catalog has no driver for ${productDefinitionId}`,
		}));
}

export function describeUnavailable(
	reasons: readonly RecipeUnavailableReason[],
): string {
	const products = new Map<string, string[]>();
	for (const { detail, productDefinitionId } of reasons)
		products.set(detail, [
			...(products.get(detail) ?? []),
			productDefinitionId,
		]);
	return [...products]
		.map(([detail, ids]) => `no driver for ${ids.join(", ")} (${detail})`)
		.join("; ");
}
