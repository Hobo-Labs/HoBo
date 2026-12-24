import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { STANDARD_RECIPE_TERMS } from "@hobo/cloud-defaults/deployment-recipes";
import type { ResourceDefinition } from "@hobo/control-plane";
import { must } from "@hobo/core/total-access";
import type { SelectionCandidate } from "@hobo/manifest-profiles";
import { readRecipeTerms } from "@hobo/manifest-recipes";
import { afterEach, describe, expect, it } from "vitest";
import { createComposedHoboCli } from "../src/cli.js";
import {
	CATALOG_GAPS,
	FIRST_PARTY_CANDIDATES,
	FIRST_PARTY_DEFINITIONS,
} from "../src/first-party-catalog.js";
import { createDefaultYardRuntime } from "../src/index.js";
import {
	describeUnavailable,
	recipeUnavailableReasons,
} from "../src/recipe-availability.js";
import { writeOfferProject } from "./support/offer-projects.js";

const recipes = STANDARD_RECIPE_TERMS.map(readRecipeTerms);
const recipe = (id: string) =>
	must(
		recipes.find((entry) => entry.id === id),
		id,
	);

function register(productDefinitionId: string): SelectionCandidate {
	return {
		...must(FIRST_PARTY_CANDIDATES[0], "candidate"),
		definitionId: productDefinitionId,
		hasRegisteredDriver: true,
	};
}

async function runCli(
	args: readonly string[],
	{
		cwd = import.meta.dirname,
		installed = [],
	}: { cwd?: string; installed?: readonly ResourceDefinition[] } = {},
) {
	const runtime = createDefaultYardRuntime({ env: {} });
	const cli = createComposedHoboCli({
		yardRuntime: {
			...runtime,
			registry: {
				catalogHash: runtime.registry.catalogHash,
				providers: () => runtime.registry.providers(),
				definitions: () => [...runtime.registry.definitions(), ...installed],
			},
		},
	});
	const { stdout } = await cli.run([...args, "--json"], { cwd });
	return JSON.parse(stdout);
}
const recipesCommand = (...args: string[]) => runCli(["recipes", ...args]);

const NEON_RECIPE = "recipe.neon.claimable-sql-sandbox/v1";
const neonDriver: ResourceDefinition = {
	...must(FIRST_PARTY_DEFINITIONS[0], "definition"),
	id: "neon.claimable-postgres/v1",
};

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0))
		await rm(dir, { recursive: true, force: true });
});
async function offer(
	recipeId: string,
	installed: readonly ResourceDefinition[] = [],
) {
	const cwd = await mkdtemp(path.join(tmpdir(), "hobo-offer-available-"));
	dirs.push(cwd);
	await writeOfferProject(cwd, { name: "report", resources: { site: "web" } });
	return await runCli(["offer", recipeId, "--home", path.join(cwd, "home")], {
		cwd,
		installed,
	});
}

describe("recipe availability", () => {
	it("follows the catalog for every shipped recipe", () => {
		const registered = new Set(
			FIRST_PARTY_CANDIDATES.map((candidate) => candidate.definitionId),
		);
		for (const entry of recipes) {
			const missing = new Set(
				entry.placements
					.map((placement) => placement.productDefinitionId)
					.filter((product) => !registered.has(product)),
			);
			expect(
				recipeUnavailableReasons(entry).map(
					(reason) => reason.productDefinitionId,
				),
				entry.id,
			).toEqual([...missing].sort());
		}
	});

	it("explains every missing product with its provider's recorded gap", () => {
		const gaps = new Map(
			CATALOG_GAPS.map((gap) => [gap.providerId, gap.detail]),
		);
		const reasons = recipes.flatMap((entry) => recipeUnavailableReasons(entry));
		expect(reasons.length).toBeGreaterThan(0);
		for (const reason of reasons)
			expect(reason.detail).toBe(gaps.get(reason.providerId));
	});

	it("becomes available when its last missing product gets a driver", () => {
		const sandbox = recipe("recipe.neon.claimable-sql-sandbox/v1");
		expect(recipeUnavailableReasons(sandbox)).toMatchObject([
			{ productDefinitionId: "neon.claimable-postgres/v1", providerId: "neon" },
		]);
		const driver = register("neon.claimable-postgres/v1");
		const catalog = [...FIRST_PARTY_CANDIDATES, driver];
		expect(recipeUnavailableReasons(sandbox, catalog)).toEqual([]);
		expect(
			recipeUnavailableReasons(sandbox, [
				...FIRST_PARTY_CANDIDATES,
				{ ...driver, hasRegisteredDriver: false },
			]),
		).toHaveLength(1);
		expect(
			recipeUnavailableReasons(
				recipe("recipe.cloudflare-neon.portable-sql-api/v1"),
				catalog,
			).map((reason) => reason.providerId),
		).toEqual(["cloudflare"]);
	});

	it("names a product whose provider has no recorded gap", () => {
		const [reason] = recipeUnavailableReasons(
			recipe("recipe.netlify.claimable-generated-report/v1"),
			[],
		);
		expect(reason).toEqual({
			productDefinitionId: "netlify.anonymous-static-site/v1",
			providerId: "netlify",
			detail:
				"HoBo's catalog has no driver for netlify.anonymous-static-site/v1",
		});
	});

	it("states each provider's reason once", () => {
		const text = describeUnavailable(
			recipeUnavailableReasons(
				recipe("recipe.cloudflare.claimable-webhook-inbox/v1"),
			),
		);
		expect(text).toMatch(
			/^no driver for cloudflare\.temporary-kv\/v1, cloudflare\.temporary-workers-api\/v1 \([^)]+\)$/u,
		);
	});
});

describe("hobo recipes", () => {
	it("lists the unavailable recipes and why in text and data", async () => {
		const { data, message } = await recipesCommand("list");
		const listed: readonly {
			recipeId: string;
			unavailableReasons: readonly { detail: string }[];
		}[] = data.recipes;
		const unavailable = listed.filter(
			(entry) => entry.unavailableReasons.length > 0,
		);
		expect(message.split("\n")[0]).toBe(
			`hobo recipes: 0 configured in this project, ${recipes.length} to inspect, ${unavailable.length} unavailable`,
		);
		expect(message.split("\n").slice(1)).toEqual(
			unavailable.map((entry) =>
				expect.stringContaining(
					`Unavailable: ${entry.recipeId}: no driver for`,
				),
			),
		);
		expect(message).toContain("Neon is retiring neon.new");
	});

	it("shows why a recipe is unavailable, and nothing when it has its drivers", async () => {
		const neon = await recipesCommand(
			"show",
			"recipe.neon.claimable-sql-sandbox/v1",
		);
		expect(neon.ok).toBe(true);
		expect(neon.message).toContain(
			"\nUnavailable: no driver for neon.claimable-postgres/v1 (Neon is retiring neon.new",
		);
		expect(neon.data.unavailableReasons).toHaveLength(1);
		const netlify = await recipesCommand(
			"show",
			"recipe.netlify.claimable-generated-report/v1",
		);
		expect(netlify.message).not.toContain("Unavailable");
		expect(netlify.data.unavailableReasons).toEqual([]);
	});

	it("counts an installed driver", async () => {
		const shown = await runCli(["recipes", "show", NEON_RECIPE], {
			installed: [neonDriver],
		});
		expect(shown.data.unavailableReasons).toEqual([]);
	});
});

describe("hobo offer", () => {
	it("says why a recipe is unavailable instead of asking for Yards", async () => {
		const refused = await offer(NEON_RECIPE);
		expect(refused).toMatchObject({
			ok: false,
			code: "HOBO_OFFER_RECIPE_UNAVAILABLE",
			data: {
				unavailableReasons: [
					{ productDefinitionId: "neon.claimable-postgres/v1" },
				],
			},
		});
		expect(refused.message).toContain("Neon is retiring neon.new");
	});

	it("asks for Yards once every product has a driver", async () => {
		const installed = await offer(NEON_RECIPE, [neonDriver]);
		expect(installed.code).toBe("HOBO_OFFER_YARDS_REQUIRED");
	});
});
