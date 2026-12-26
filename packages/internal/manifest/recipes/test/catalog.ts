import { STANDARD_RECIPE_TERMS } from "@hobo/cloud-defaults/deployment-recipes";
import { registerProviderYard } from "@hobo/yards";
import { composeYard } from "@hobo/yards/catalog";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
	createRecipeCatalog,
	type RecipeTermsInput,
	type SolutionRecipe,
	type SolutionRecipeInput,
} from "../src/index.js";
import {
	catalogDigestOf,
	compileInputFor,
	evidenceFor,
	toCandidate,
} from "./fixtures.js";

export function fixtureYard(
	name: string,
	provider: string,
	products: Readonly<Record<string, string>>,
) {
	const catalog = composeYard(name, { provider, regions: [], bindings: [] });
	const mappings = Object.fromEntries(
		Object.entries(products).map(([primitive, productDefinitionId]) => [
			primitive,
			{
				productDefinitionId,
				build: () =>
					Effect.die("recipe planning must not provision test resources"),
			},
		]),
	);
	return registerProviderYard(catalog, {
		mappings,
		providers: () => Layer.empty,
	});
}
function fixtureRecipe(terms: RecipeTermsInput) {
	const yards = terms.yards.map((term) => ({
		...term,
		yard: fixtureYard(
			term.yardId,
			term.providerId,
			Object.fromEntries(
				terms.placements
					.filter((row) => row.yardId === term.yardId)
					.map((row) => [row.primitive, row.productDefinitionId]),
			),
		),
	}));
	return {
		...terms,
		yards,
		placements: terms.placements.map((row) => {
			const yard = yards.find((entry) => entry.yardId === row.yardId)?.yard;
			if (!yard) throw new Error("unknown fixture yard");
			return { ...row, yard };
		}),
	};
}
export const { find: findStandardRecipe, recipes: STANDARD_SOLUTION_RECIPES } =
	createRecipeCatalog(STANDARD_RECIPE_TERMS.map(fixtureRecipe));

const DAY = 24 * 60 * 60 * 1000;
const SERVER_PRODUCT = {
	definitionId: "fixture.private-server/v1",
	providerId: "fixture",
	profiles: ["api.http/v1"],
	runtimeModels: ["vm_iaas"],
	producesBindingProfiles: ["binding.http/v1"],
} as const;
const serverYard = fixtureYard("server", SERVER_PRODUCT.providerId, {
	api: SERVER_PRODUCT.definitionId,
});

export const PRIVATE_SERVER = {
	schemaVersion: "hobo.solution-recipe/v1",
	id: "recipe.test.private-server/v1",
	displayName: "Private server",
	description: "One private server.",
	yards: [
		{
			yard: serverYard,
			resourceOnly: false,
			sponsored: false,
			lease: {
				bootstrapClass: "anonymous-claimable",
				cleanupPolicy: "delete",
				renewable: false,
				claimByMsFromStart: DAY,
			},
		},
	],
	placements: [
		{
			placementId: "app",
			yard: serverYard,
			campId: "host",
			primitive: "api",
			capabilityRef: "app",
			satisfiesProfileId: "api.http/v1",
			runtimeModel: "vm_iaas",
			claim: {
				mode: "resource-claim",
				atomicity: "single-resource",
				actionCount: 1,
				deadlineMsFromStart: DAY,
				creatorAuthorityAfterClaim: "rotatable",
			},
		},
	],
	edges: [],
	delivers: {
		claimCount: 1,
		claimKind: "provider-native",
		persistence: "persistent",
		realtime: "websocket",
		credentialCustody: "secret-ref",
		bootstrap: "public-anonymous",
	},
	bootstrap: {
		sponsoredCostCapMinorUnits: 0,
		sourceDisclosure: "public-source",
		offerTtlMs: DAY,
	},
} as const satisfies SolutionRecipeInput;

export function compileInputForServer(recipe: SolutionRecipe) {
	const catalog = [toCandidate(SERVER_PRODUCT)];
	return compileInputFor(recipe, {
		catalog,
		catalogDigest: catalogDigestOf(catalog),
		evidence: [evidenceFor(SERVER_PRODUCT)],
	});
}

export const SERVER_TERMS = {
	region: "nyc3",
	size: "s-2vcpu-4gb",
	image: "ubuntu-24-04-x64",
	minimumVcpus: 2,
	minimumMemoryMb: 4096,
	minimumDiskGb: 80,
	hours: 24,
	maximumUsdMicros: 1_000_000,
	setupDigest: `sha256:${"a".repeat(64)}`,
};
