import type { SelectionCandidate } from "@hobo/manifest-profiles";
import type { RecipeTerms } from "@hobo/manifest-recipes";
import { CATALOG_GAPS, FIRST_PARTY_CANDIDATES } from "./first-party-catalog.js";

export interface RecipeUnavailableReason {
	readonly productDefinitionId: string;
	readonly providerId: string;
	readonly detail: string;
	readonly unproven?: true;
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
	const proven = new Set(
		catalog
			.filter(({ implementsProfiles }) =>
				implementsProfiles.some(({ conformance }) => conformance === "pass"),
			)
			.map(({ definitionId }) => definitionId),
	);
	const missing = new Map<string, string>();
	for (const { productDefinitionId, yardId } of recipe.placements)
		if (!runnable.has(productDefinitionId))
			missing.set(
				productDefinitionId,
				recipe.yards.find((yard) => yard.yardId === yardId)?.providerId ??
					"unknown",
			);
	const unproven = recipe.placements.flatMap(
		({ server, productDefinitionId, yardId }): RecipeUnavailableReason[] =>
			server &&
			runnable.has(productDefinitionId) &&
			!proven.has(productDefinitionId)
				? [
						{
							productDefinitionId,
							providerId:
								recipe.yards.find((yard) => yard.yardId === yardId)
									?.providerId ?? "unknown",
							detail: "HoBo has not proven it on a live account",
							unproven: true,
						},
					]
				: [],
	);
	const absent = [...missing]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([productDefinitionId, providerId]) => ({
			productDefinitionId,
			providerId,
			detail:
				CATALOG_GAPS.find((gap) => gap.providerId === providerId)?.detail ??
				`HoBo's catalog has no driver for ${productDefinitionId}`,
		}));
	return [...absent, ...unproven];
}

export function describeUnavailable(
	reasons: readonly RecipeUnavailableReason[],
): string {
	const products = new Map<string, { driver: string; ids: string[] }>();
	for (const { detail, productDefinitionId, unproven } of reasons)
		products.set(detail, {
			driver: unproven ? "no qualified driver" : "no driver",
			ids: [...(products.get(detail)?.ids ?? []), productDefinitionId],
		});
	return [...products]
		.map(
			([detail, { driver, ids }]) =>
				`${driver} for ${ids.join(", ")} (${detail})`,
		)
		.join("; ");
}
