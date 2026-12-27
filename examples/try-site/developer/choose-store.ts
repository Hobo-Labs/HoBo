import { STANDARD_RECIPE_TERMS } from "@hobo/cloud-defaults/deployment-recipes";
import {
	createCapabilityProfileRegistry,
	DEFAULT_TRUST_POLICY,
	parseCapabilityRequirement,
	STANDARD_CAPABILITY_PROFILES,
	selectCapabilityImplementation,
} from "@hobo/manifest-profiles";
import type { DeveloperExample } from "./example.js";

export class StoreRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StoreRefused";
	}
}

function storeProfile(recipeId: string) {
	const recipe = STANDARD_RECIPE_TERMS.find(({ id }) => id === recipeId);
	const placement = recipe?.placements.find(
		({ primitive }) => primitive === "data" || primitive === "kv",
	);
	if (!placement) throw new Error(`${recipeId} places no store.`);
	return placement.satisfiesProfileId;
}

export function chooseStore<Store>(
	example: DeveloperExample<Store>,
	id: string,
	nowMs = Date.now(),
): void {
	const { standard, others } = example.stores;
	if (id === standard) return;
	const candidate = Object.hasOwn(others, id) ? others[id] : undefined;
	if (!candidate)
		throw new StoreRefused(
			`${example.title} knows no store named ${id}. Choose one of: ${[standard, ...Object.keys(others)].join(", ")}.`,
		);
	const { rejections } = selectCapabilityImplementation({
		requirement: parseCapabilityRequirement({
			requiredProfiles: [{ profileId: storeProfile(example.recipe) }],
		}),
		registry: createCapabilityProfileRegistry(STANDARD_CAPABILITY_PROFILES),
		candidates: [candidate],
		policy: DEFAULT_TRUST_POLICY,
		nowMs,
	});
	const reasons = rejections.map(({ code, detail }) => `${code}: ${detail}`);
	throw new StoreRefused(
		[
			`${example.title} can’t use ${id} here. Nothing was started.`,
			...(reasons.length > 0
				? reasons
				: [
						"It would fit, but this command only starts a store on your computer.",
					]),
			`Use --store=${standard}.`,
		].join("\n"),
	);
}
