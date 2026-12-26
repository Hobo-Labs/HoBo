import type { CommandModule, YardRuntime } from "@hobo/commands";

import {
	describeUnavailable,
	recipeUnavailableReasons,
} from "./recipe-availability.js";
import {
	driverCatalogOf,
	listRecipeSummaries,
	loadProjectRecipes,
	RecipePlaneError,
	requireRecipeTerms,
	summarizeRecipe,
} from "./recipe-plane.js";

export interface RecipesCommandDeps {
	readonly runtime: YardRuntime;
	readonly now?: () => number;
}

export function createRecipesCommand({
	runtime,
	now = () => Date.now(),
}: RecipesCommandDeps): CommandModule<"recipes"> {
	return {
		run: async ({ args, context, flags }) => {
			const subcommand = args[0] ?? "list";
			let installed: Awaited<ReturnType<typeof loadProjectRecipes>>;
			try {
				installed = await loadProjectRecipes(flags.cwd || context.cwd);
			} catch (error) {
				if (!(error instanceof RecipePlaneError)) throw error;
				return {
					ok: false,
					status: error.code,
					code: "HOBO_RECIPES_INVALID_MODULE",
					message: error.message,
				};
			}

			if (subcommand === "list") {
				const catalog = await driverCatalogOf(runtime);
				const recipes = listRecipeSummaries(installed).map((summary) => ({
					...summary,
					unavailableReasons: recipeUnavailableReasons(
						requireRecipeTerms(summary.recipeId, installed),
						now(),
						catalog,
					),
				}));
				const unavailable = recipes.filter(
					(recipe) => recipe.unavailableReasons.length > 0,
				);
				return {
					ok: true,
					status: "listed",
					code: "HOBO_RECIPES_LISTED",
					message: [
						`hobo recipes: ${installed.length} configured in this project, ${recipes.length} to inspect, ${unavailable.length} unavailable`,
						...unavailable.map(
							(recipe) =>
								`Unavailable: ${recipe.recipeId}: ${describeUnavailable(recipe.unavailableReasons)}`,
						),
					].join("\n"),
					data: { command: "recipes", recipes },
				};
			}

			if (subcommand === "show") {
				const recipeId = args[1];
				if (recipeId === undefined) {
					return {
						ok: false,
						status: "usage",
						code: "HOBO_RECIPES_USAGE",
						message: "hobo recipes show <recipe-id>",
						remediation: [
							"Run `hobo recipes list` to see configured recipes and available templates.",
						],
					};
				}
				try {
					const recipe = requireRecipeTerms(recipeId, installed);
					const catalog = await driverCatalogOf(runtime);
					const unavailableReasons = recipeUnavailableReasons(
						recipe,
						now(),
						catalog,
					);
					const products = new Map(
						catalog.map((product) => [product.definitionId, product]),
					);
					return {
						ok: true,
						status: "shown",
						code: "HOBO_RECIPES_SHOWN",
						message: [
							`hobo recipes show ${recipe.id}: ${recipe.displayName}`,
							...(unavailableReasons.length > 0
								? [`Unavailable: ${describeUnavailable(unavailableReasons)}`]
								: []),
						].join("\n"),
						data: {
							command: "recipes",
							summary: summarizeRecipe(recipe),
							description: recipe.description,
							unavailableReasons,
							delivers: recipe.delivers,
							yards: recipe.yards.map((yard) => ({
								yardId: yard.yardId,
								providerId: yard.providerId,
								resourceOnly: yard.resourceOnly,
								sponsored: yard.sponsored,
								bootstrapClass: yard.lease.bootstrapClass,
								cleanupPolicy: yard.lease.cleanupPolicy,
								renewable: yard.lease.renewable,
								claimByMsFromStart: yard.lease.claimByMsFromStart,
							})),
							placements: recipe.placements.map((placement) => ({
								placementId: placement.placementId,
								yardId: placement.yardId,
								campId: placement.campId ?? null,
								primitive: placement.primitive,
								capabilityRef: placement.capabilityRef,
								satisfiesProfileId: placement.satisfiesProfileId,
								productDefinitionId: placement.productDefinitionId,
								claimMode: placement.claim.mode,
								claimAtomicity: placement.claim.atomicity,
								claimActionCount: placement.claim.actionCount,
								creatorAuthorityAfterClaim:
									products.get(placement.productDefinitionId)
										?.creatorAuthorityAfterClaim ??
									placement.claim.creatorAuthorityAfterClaim,
								postClaimActions: placement.claim.postClaimActions,
							})),
							edges: recipe.edges.map((edge) => ({
								edgeId: edge.edgeId,
								fromPlacementId: edge.fromPlacementId,
								toPlacementId: edge.toPlacementId,
								primary: edge.primary,
								fallbacks: edge.fallbacks,
							})),
							requiredConsents: recipe.bootstrap.requiredConsents,
							sponsoredCostCapMinorUnits:
								recipe.bootstrap.sponsoredCostCapMinorUnits,
						},
					};
				} catch (error) {
					if (error instanceof RecipePlaneError) {
						return {
							ok: false,
							status: "unknown-recipe",
							code: "HOBO_RECIPES_UNKNOWN",
							message: error.message,
							remediation: [
								"Run `hobo recipes list` to see configured recipes and available templates.",
							],
						};
					}
					throw error;
				}
			}

			return {
				ok: false,
				status: "usage",
				code: "HOBO_RECIPES_USAGE",
				message: `hobo recipes: unknown subcommand "${subcommand}"`,
				remediation: [
					"Use `hobo recipes list` or `hobo recipes show <recipe-id>`.",
				],
			};
		},
	};
}
