import { repoPath } from "@hobo/repo-root";
import { describe, expect, it } from "vitest";

import {
	AppCatalogError,
	buildAppCatalog,
	loadAppCatalog,
} from "../app-catalog.js";
import hello from "../listings/hello-world.json" with { type: "json" };

const support = "# Site\n\n## Try an app in your browser\n";
const [browser] = hello.targets;
const build = (...listings: readonly object[]) =>
	buildAppCatalog(
		listings.map((listing, index) => ({
			file: `${index}.json`,
			text: JSON.stringify(listing),
		})),
		async (file) => (file === hello.support.path ? support : undefined),
		{ runs: [], digestSource: async () => "0".repeat(64) },
	);
const problems = (...listings: readonly object[]) =>
	build(...listings).then(
		() => [],
		(error) => {
			if (!(error instanceof AppCatalogError)) throw error;
			return error.problems.map(({ file, path }) => file + path);
		},
	);

describe("app catalog", () => {
	it("lists every app once and gates hosting HoBo can't offer", async () => {
		const { apps } = await loadAppCatalog(repoPath("."));
		expect(apps.map(({ id }) => id)).toEqual([
			"nod",
			"hello-world",
			"packing-assistant",
			"seat-booking",
			"camp-checklist",
		]);
		expect(
			apps[0]?.targets.filter(({ deploy }) => !deploy).map(({ id }) => id),
		).toEqual(["managed"]);
		expect(apps[1]?.recipes).toHaveLength(2);
	});

	it("generates the same bytes twice, whatever the file order", async () => {
		const first = await loadAppCatalog(repoPath("."));
		const second = await loadAppCatalog(repoPath("."));
		expect(JSON.stringify(second)).toBe(JSON.stringify(first));
		const other = {
			...hello,
			id: "a-greeting",
			page: { ...hello.page, anchor: "other" },
		};
		expect(JSON.stringify(await build(other, hello))).toBe(
			JSON.stringify(await build(hello, other)),
		);
	});

	it.each(["unknown", "unsupported"])(
		"turns deploy off when availability is %s",
		async (availability) => {
			const { apps } = await build({
				...hello,
				targets: [{ ...browser, evidence: { mode: "browser", availability } }],
			});
			expect(apps[0]?.targets[0]?.deploy).toBe(false);
		},
	);

	it.each<[string, string, object]>([
		[
			"an unsupported version",
			"/schemaVersion",
			{ schemaVersion: "hobo.app-listing/v2" },
		],
		[
			"a recipe that doesn't exist",
			"/recipes/0",
			{ recipes: ["recipe.example.missing/v1"] },
		],
		[
			"a missing support file",
			"/support/path",
			{ support: { path: "docs/missing.md" } },
		],
		[
			"a missing support heading",
			"/support/section",
			{ support: { ...hello.support, section: "missing" } },
		],
		[
			"a plain credential",
			"/credentials/0/reference",
			{
				credentials: [
					{
						name: "Key",
						reference: "hunter2",
						purpose: "Signs in.",
						scope: "shared",
					},
				],
			},
		],
		[
			"a pasted token",
			"/how",
			{ how: `Use ghp_${"a1B2".repeat(9)} to sign in.` },
		],
		[
			"a live run on a browser target",
			"/targets/0/evidence",
			{
				targets: [
					{
						...browser,
						evidence: { mode: "browser", availability: "credential-required" },
					},
				],
			},
		],
		[
			"a probe for a missing target",
			"/health/probes/0/target",
			{
				health: {
					status: "probed",
					probes: [{ target: "nowhere", path: "/health", status: 200 }],
				},
			},
		],
		[
			"resources tested on a missing target",
			"/minimumResources/target",
			{
				minimumResources: {
					status: "tested",
					target: "nowhere",
					revision: "a".repeat(40),
					date: "2026-12-26",
					cpus: 1,
					memoryMb: 512,
					diskMb: 1024,
					record: "https://example.com/run",
				},
			},
		],
		[
			"a default that isn't an option",
			"/setup/0/standard",
			{ setup: [{ ...hello.setup[0], standard: "Somewhere else" }] },
		],
	])("refuses %s at its field", async (_, path, change) => {
		const found = await problems({ ...hello, ...change });
		expect(found.length).toBeGreaterThan(0);
		for (const at of found) expect(at).toContain(`0.json${path}`);
	});

	it("explains a missing field only for the status the listing chose", async () => {
		await expect(
			build({ ...hello, health: { status: "none" } }),
		).rejects.toThrow(
			/^0\.json#\/health must have required property 'reason'$/u,
		);
	});

	it("refuses a repeated app and names both files", async () => {
		await expect(build(hello, hello)).rejects.toThrow(
			'1.json#/id repeats "hello-world" from 0.json',
		);
	});

	it.each([
		`ghp_${"a1B2".repeat(9)}`,
		`AKIA${"A1B2".repeat(4)}`,
		"password=hunter2",
	])("refuses a pasted secret without repeating it", async (secret) => {
		const failure = await build({
			...hello,
			how: secret,
			support: { path: `docs/${secret}.md` },
		}).catch(String);
		expect(failure).toContain("/how looks like a credential");
		expect(failure).not.toContain(secret);
	});

	it("accepts help text that points to the owner store", async () => {
		const how =
			"Set your token: owner://NOD_AUTH_TOKEN1. Reset your password: open Settings.";
		await expect(build({ ...hello, how })).resolves.toBeDefined();
	});

	it("says when a listing is not valid JSON", async () => {
		await expect(
			buildAppCatalog([{ file: "0.json", text: "{,}" }], async () => support, {
				runs: [],
				digestSource: async () => undefined,
			}),
		).rejects.toThrow("0.json# is not valid JSON");
	});
});
