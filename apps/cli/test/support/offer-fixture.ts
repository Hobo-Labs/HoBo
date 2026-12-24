import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID } from "@hobo/cloud-netlify";
import { afterEach } from "vitest";
import {
	createOfferKeys,
	type OfferProject,
	publishOfferEvidence,
	publishTrustRoot,
	writeOfferProject,
} from "./offer-projects.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs) await rm(dir, { recursive: true, force: true });
	dirs.length = 0;
});

export const NOW = 1_754_700_000_000;
export const RECIPE_ID = "recipe.netlify.claimable-generated-report/v1";

const keys = createOfferKeys();

export const writeBindle = (
	dir: string,
	resources: OfferProject["resources"] = { site: "web" },
): Promise<void> =>
	writeOfferProject(dir, { name: "generated-report", resources });

export async function writeRecipe(
	dir: string,
	mutation = "(recipe) => recipe",
): Promise<void> {
	const recipes = new URL(
		"../fixtures/offers/netlify-report.ts",
		import.meta.url,
	);
	await writeFile(
		path.join(dir, ".hobo", "recipes.mjs"),
		[
			`import recipes, { otherSite } from ${JSON.stringify(recipes.href)};`,
			`export default recipes.map(${mutation});`,
			"void otherSite;",
			"",
		].join("\n"),
	);
}

export async function tempHome(prefix: string): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

export async function projectWithStaticSite(): Promise<string> {
	const dir = await tempHome("hobo-offer-accept-");
	await writeOfferProject(dir, {
		name: "generated-report",
		resources: { site: "web" },
		recipes: "netlify-report",
	});
	return dir;
}

export async function publishNetlifyTrust(home: string): Promise<void> {
	await publishTrustRoot(home, keys, ["netlify"]);
	await publishOfferEvidence(home, keys, NOW, {
		providerId: "netlify",
		productDefinitionId: NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID,
	});
}
