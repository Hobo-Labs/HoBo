import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { STANDARD_RECIPE_TERMS } from "@hobo/cloud-defaults/deployment-recipes";
import type { ResourceDefinition } from "@hobo/control-plane";
import { must } from "@hobo/core/total-access";
import type { SelectionCandidate } from "@hobo/manifest-profiles";
import { readRecipeTerms } from "@hobo/manifest-recipes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const NOW = Date.parse("2026-12-26T12:00:00.000Z");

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
		providerId: "cloudflare",
		hasRegisteredDriver: true,
		evidenceExpiresAtMs: NOW + 1,
		evidenceSignatureValid: true,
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

const GAP_RECIPE = "recipe.cloudflare-neon.portable-sql-api/v1";
const GAP_PRODUCT = "cloudflare.temporary-workers-api/v1";
const GAP_DETAIL = "the Cloudflare temporary-account products do not declare";
const definition = must(FIRST_PARTY_DEFINITIONS[0], "definition");
const missingDriver: ResourceDefinition = {
	...definition,
	id: GAP_PRODUCT,
	providerId: "cloudflare",
	semantics: {
		...must(definition.semantics, "semantics"),
		evidenceExpiresAtMs: NOW + 1,
		evidenceSignatureValid: true,
		creatorAuthorityAfterClaim: "reauthorization-required",
	},
};

const dirs: string[] = [];
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
afterEach(async () => {
	vi.useRealTimers();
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
				recipeUnavailableReasons(entry, NOW).map(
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
		const reasons = recipes.flatMap((entry) =>
			recipeUnavailableReasons(entry, NOW),
		);
		expect(reasons.length).toBeGreaterThan(0);
		for (const reason of reasons)
			expect(reason.detail).toBe(gaps.get(reason.providerId));
	});

	it("becomes available only with a driver and current evidence", () => {
		const sandbox = recipe(GAP_RECIPE);
		expect(recipeUnavailableReasons(sandbox, NOW)).toMatchObject([
			{ productDefinitionId: GAP_PRODUCT, providerId: "cloudflare" },
		]);
		const driver = register(GAP_PRODUCT);
		const catalog = [...FIRST_PARTY_CANDIDATES, driver];
		expect(recipeUnavailableReasons(sandbox, NOW, catalog)).toEqual([]);
		expect(
			recipeUnavailableReasons(sandbox, NOW, [
				...FIRST_PARTY_CANDIDATES,
				{ ...driver, hasRegisteredDriver: false },
			]),
		).toHaveLength(1);
		const { evidenceExpiresAtMs: _expiry, ...unchecked } = driver;
		for (const [candidate, detail] of [
			[{ ...driver, evidenceExpiresAtMs: NOW }, "expired on 2026-12-26"],
			[{ ...driver, evidenceSignatureValid: false }, "signature"],
			[unchecked, "no check of the provider's current pages is recorded"],
		] as const) {
			const reasons = recipeUnavailableReasons(sandbox, NOW, [
				...FIRST_PARTY_CANDIDATES,
				candidate,
			]);
			expect(reasons).toMatchObject([
				{ code: "EVIDENCE_STALE", detail: expect.stringContaining(detail) },
			]);
			expect(describeUnavailable(reasons)).toMatch(
				/^no current evidence for cloudflare\.temporary-workers-api\/v1 \(/u,
			);
		}
	});

	it("rents a server only from a driver proven for the profile it needs", () => {
		const sandbox = recipe("recipe.neon.claimable-sql-sandbox/v1");
		const unproven = register("neon.claimable-postgres/v1");
		const profile = must(unproven.implementsProfiles[0], "profile");
		const driver: SelectionCandidate = {
			...unproven,
			implementsProfiles: [{ ...profile, conformance: "pass" }],
		};
		const server = {
			region: "test1",
			size: "test-4cpu-16gb",
			image: "ubuntu-24-04-x64",
			minimumVcpus: 4,
			minimumMemoryMb: 16_384,
			minimumDiskGb: 100,
			hours: 24,
			maximumUsdMicros: 5_000_000,
			setupDigest: `sha256:${"a".repeat(64)}`,
		};
		const reasonsFor = (satisfiesProfileId: string) =>
			recipeUnavailableReasons(
				{
					...sandbox,
					placements: sandbox.placements.map((placement) => ({
						...placement,
						satisfiesProfileId,
						server,
					})),
				},
				NOW,
				[driver],
			);
		expect(reasonsFor(profile.profileId)).toEqual([]);
		const reasons = reasonsFor("other.profile/v1");
		expect(reasons).toMatchObject([{ code: "CONFORMANCE_FAILED" }]);
		expect(describeUnavailable(reasons)).toContain("no qualified driver for");
	});

	it("names a product whose provider has no recorded gap", () => {
		const [reason] = recipeUnavailableReasons(
			recipe("recipe.netlify.claimable-generated-report/v1"),
			NOW,
			[],
		);
		expect(reason).toEqual({
			productDefinitionId: "netlify.anonymous-static-site/v1",
			providerId: "netlify",
			code: "NO_REGISTERED_DRIVER",
			detail:
				"HoBo's catalog has no driver for netlify.anonymous-static-site/v1",
		});
	});

	it("states each provider's reason once", () => {
		const text = describeUnavailable(
			recipeUnavailableReasons(
				recipe("recipe.cloudflare.claimable-webhook-inbox/v1"),
				NOW,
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
		expect(message).toContain(GAP_DETAIL);
	});

	it("shows why a recipe is unavailable, and nothing when it has its drivers", async () => {
		const missing = await recipesCommand("show", GAP_RECIPE);
		expect(missing.ok).toBe(true);
		expect(missing.message).toContain(
			`\nUnavailable: no driver for ${GAP_PRODUCT} (${GAP_DETAIL}`,
		);
		expect(missing.data.unavailableReasons).toHaveLength(1);
		for (const available of [
			"recipe.netlify.claimable-generated-report/v1",
			"recipe.neon.claimable-sql-sandbox/v1",
		]) {
			const shown = await recipesCommand("show", available);
			expect(shown.message, available).not.toContain("Unavailable");
			expect(shown.data.unavailableReasons, available).toEqual([]);
		}
	});

	it("counts an installed driver", async () => {
		const shown = await runCli(["recipes", "show", GAP_RECIPE], {
			installed: [missingDriver],
		});
		expect(shown.data.unavailableReasons).toEqual([]);
	});

	it("refuses an installed driver whose evidence expired", async () => {
		vi.setSystemTime(NOW + 1);
		const shown = await runCli(["recipes", "show", GAP_RECIPE], {
			installed: [missingDriver],
		});
		expect(shown.data.unavailableReasons).toMatchObject([
			{ code: "EVIDENCE_STALE" },
		]);
	});

	it("states the product's claim authority over the recipe's copy", async () => {
		const shown = await runCli(["recipes", "show", GAP_RECIPE], {
			installed: [missingDriver],
		});
		expect(shown.data.placements).toMatchObject([
			{
				productDefinitionId: GAP_PRODUCT,
				creatorAuthorityAfterClaim: "reauthorization-required",
			},
			{
				productDefinitionId: "neon.claimable-postgres/v1",
				creatorAuthorityAfterClaim: "absent",
			},
		]);
	});
});

describe("hobo offer", () => {
	it("says why a recipe is unavailable instead of asking for Yards", async () => {
		const refused = await offer(GAP_RECIPE);
		expect(refused).toMatchObject({
			ok: false,
			code: "HOBO_OFFER_RECIPE_UNAVAILABLE",
			data: {
				unavailableReasons: [{ productDefinitionId: GAP_PRODUCT }],
			},
		});
		expect(refused.message).toContain(GAP_DETAIL);
	});

	it("asks for Yards once every product has a driver and current evidence", async () => {
		const installed = await offer(GAP_RECIPE, [missingDriver]);
		expect(installed.code).toBe("HOBO_OFFER_YARDS_REQUIRED");
	});
});
