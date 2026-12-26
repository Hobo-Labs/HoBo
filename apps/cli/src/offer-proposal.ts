import { join } from "node:path";
import {
	type CommandResult,
	loadBindleDefinition,
	type YardRuntime,
} from "@hobo/commands";
import {
	assertOfferIsSecretFree,
	buildDeploymentOffer,
	type DeploymentOffer,
	type OfferSigner,
} from "@hobo/manifest-recipes";
import { importCurrentModule } from "./current-module-import.js";
import {
	describeUnavailable,
	recipeUnavailableReasons,
} from "./recipe-availability.js";
import {
	buildRecipeContext,
	compileTopology,
	definitionsOf,
	deploymentRequestFromBindle,
	driverCatalogOf,
	EVIDENCE_DIRECTORY,
	isAcceptedCompilation,
	isBindlePrimitive,
	loadProjectRecipes,
	RecipePlaneError,
	requireRecipe,
	requireRecipeTerms,
	type SolutionRecipe,
	wholeServerRequest,
} from "./recipe-plane.js";

export type OfferCompilation =
	| { readonly ok: true; readonly offer: DeploymentOffer }
	| { readonly ok: false; readonly refusal: CommandResult };

export interface OfferProposal {
	readonly ok: true;
	readonly catalogDigest: string;
	compile(issuedAtMs: number, signer: OfferSigner): OfferCompilation;
}

const RECIPE_REFUSALS: ReadonlyMap<string, string> = new Map([
	["recipe-yards-required", "HOBO_OFFER_YARDS_REQUIRED"],
	["invalid-recipe-module", "HOBO_OFFER_INVALID_RECIPE_MODULE"],
]);

export async function loadOfferProposal(input: {
	readonly runtime: YardRuntime;
	readonly recipeId: string;
	readonly projectDir: string;
	readonly home: string;
	readonly evidenceAtMs: number;
}): Promise<OfferProposal | Extract<OfferCompilation, { ok: false }>> {
	const { runtime, recipeId, projectDir, home, evidenceAtMs } = input;
	let recipe: SolutionRecipe;
	try {
		const terms = requireRecipeTerms(
			recipeId,
			await loadProjectRecipes(projectDir),
		);
		const unavailableReasons = recipeUnavailableReasons(
			terms,
			evidenceAtMs,
			await driverCatalogOf(runtime),
		);
		if (unavailableReasons.length > 0)
			return {
				ok: false,
				refusal: {
					ok: false,
					status: "unavailable",
					code: "HOBO_OFFER_RECIPE_UNAVAILABLE",
					message: `hobo offer ${recipeId}: this recipe is unavailable: ${describeUnavailable(unavailableReasons)}.`,
					remediation: [
						"Run `hobo recipes list` to see which recipes are available.",
					],
					data: { command: "offer", recipeId, unavailableReasons },
				},
			};
		recipe = await requireRecipe(recipeId, projectDir);
	} catch (error) {
		if (!(error instanceof RecipePlaneError)) throw error;
		return {
			ok: false,
			refusal: {
				ok: false,
				status: error.code,
				code: RECIPE_REFUSALS.get(error.code) ?? "HOBO_OFFER_UNKNOWN_RECIPE",
				message: error.message,
				remediation: [
					"Run `hobo recipes list` to see configured recipes and available templates.",
				],
			},
		};
	}
	const bindle = await loadBindleDefinition(projectDir, {
		importModule: importCurrentModule,
	});
	if (bindle === null)
		return {
			ok: false,
			refusal: {
				ok: false,
				status: "no-bindle",
				code: "HOBO_OFFER_NO_BINDLE",
				message: `hobo offer: no Bindle source found in ${projectDir}`,
				remediation: [
					"Run `hobo new` to scaffold a project, or run from a directory with a bindle source.",
				],
			},
		};
	const unlistable = recipe.bootstrap.requiredConsents.filter(
		(consent) => consent.includes(",") || consent.trim() !== consent,
	);
	if (unlistable.length > 0)
		return {
			ok: false,
			refusal: {
				ok: false,
				status: "rejected",
				code: "HOBO_OFFER_CONSENT_UNSUPPORTED",
				message: `hobo offer ${recipe.id}: consent names cannot contain a comma or start or end with a space: ${unlistable.map((consent) => JSON.stringify(consent)).join(", ")}.`,
				remediation: ["Rename these consents in the recipe."],
				data: { command: "offer", recipeId: recipe.id, consents: unlistable },
			},
		};
	const placement = recipe.placements.find(({ server }) => server);
	const uncovered = Object.values(bindle.resources).filter(
		(resource) => !placement && !isBindlePrimitive(resource.kind),
	);
	if (uncovered.length > 0)
		return {
			ok: false,
			refusal: {
				ok: false,
				status: "rejected",
				code: "HOBO_OFFER_RESOURCES_UNCOVERED",
				message: `hobo offer ${recipe.id}: an offer cannot describe ${uncovered.map((resource) => `${resource.name} (${resource.kind})`).join(", ")}.`,
				remediation: [
					"Remove these resources from the Bindle, or deploy it with `hobo up` without an offer.",
				],
				data: {
					command: "offer",
					recipeId: recipe.id,
					uncovered: uncovered.map(({ name, kind }) => ({ name, kind })),
				},
			},
		};
	const request = placement
		? wholeServerRequest(bindle.name, placement, recipe.delivers)
		: deploymentRequestFromBindle(bindle, bindle.name, recipe.delivers);
	const context = await buildRecipeContext({
		definitions: definitionsOf(runtime),
		evidenceDirectory: join(home, EVIDENCE_DIRECTORY),
		home,
	});
	const { catalogDigest } = context.catalog;
	return {
		ok: true,
		catalogDigest,
		compile(issuedAtMs, signer) {
			const compilation = compileTopology({
				recipe,
				request,
				context,
				nowMs: issuedAtMs,
			});
			if (!isAcceptedCompilation(compilation))
				return {
					ok: false,
					refusal: {
						ok: false,
						status: "rejected",
						code: "HOBO_OFFER_REJECTED",
						message: `hobo offer ${recipe.id}: ${compilation.rejections.length} blocking rejection(s)`,
						remediation: compilation.rejections.map(
							(rejection) => `${rejection.code}: ${rejection.detail}`,
						),
						data: {
							command: "offer",
							recipeId: recipe.id,
							rejections: compilation.rejections,
							catalogDigest,
							evidenceCount: context.evidence.length,
						},
					},
				};
			const offer = buildDeploymentOffer({
				compilation,
				recipe,
				request,
				catalogDigest,
				profileRegistryDigest: context.profileRegistryDigest,
				issuedAtMs,
				signer,
			});
			assertOfferIsSecretFree(offer);
			return { ok: true, offer };
		},
	};
}
