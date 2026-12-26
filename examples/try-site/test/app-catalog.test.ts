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
const source = { url: "https://example.com/docs", read: "2026-12-26" };
const proven = {
	status: "local",
	how: "Runs on this computer.",
	source,
	run: { date: "2026-12-26", software: ["Example 1.0"] },
};
const missing = {
	status: "planned",
	how: "Offered, and not connected yet.",
	source,
	next: "Connect it.",
};
const backend = {
	id: "example",
	name: "Example",
	summary: "An example backend.",
	sql: proven,
	authentication: missing,
	files: { ...missing, status: "unsupported" },
	realtime: { ...proven, status: "live" },
};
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
			"issue-tracker",
			"checkout",
			"sql-api",
			"leaderboard",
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

	it("keeps what each backend can do", async () => {
		const { apps } = await build({ ...hello, backends: [backend] });
		expect(apps[0]?.backends).toEqual([backend]);
	});

	it.each<[string, string, readonly object[]]>([
		[
			"a working feature without a run",
			"/sql",
			[{ ...backend, sql: { ...proven, run: undefined } }],
		],
		[
			"a missing feature without a next step",
			"/files",
			[{ ...backend, files: { ...missing, next: undefined } }],
		],
		[
			"a planned feature that claims a run",
			"/files",
			[{ ...backend, files: { ...missing, run: proven.run } }],
		],
		[
			"a source without the day it was read",
			"/realtime",
			[{ ...backend, realtime: { ...proven, source: { url: source.url } } }],
		],
		["a feature left out", "", [{ ...backend, authentication: undefined }]],
	])("refuses %s", async (_, path, backends) => {
		const found = await problems({ ...hello, backends });
		expect(found.length).toBeGreaterThan(0);
		for (const at of found) expect(at).toContain(`0.json/backends/0${path}`);
	});

	it.each(["cleanup", "endpoints", "failures"])(
		"refuses a developer example without %s",
		async (field) => {
			const developer = {
				start: ["pnpm start"],
				cleanup: ["pnpm reset"],
				endpoints: [{ request: "GET /", result: "200" }],
				failures: [{ when: "It stops.", shows: "503", fix: "Start it." }],
				cost: "Free.",
				portability: ["Any server works."],
			};
			await expect(build({ ...hello, developer })).resolves.toBeDefined();
			expect(
				await problems({ ...hello, developer: { ...developer, [field]: [] } }),
			).toEqual([expect.stringContaining(`0.json/developer/${field}`)]);
		},
	);

	it("asks a working feature for its run and nothing else", async () => {
		const sql = { ...proven, run: undefined };
		await expect(
			build({ ...hello, backends: [{ ...backend, sql }] }),
		).rejects.toThrow(
			/^0\.json#\/backends\/0\/sql must have required property 'run'$/u,
		);
	});

	it("refuses a repeated backend", async () => {
		await expect(
			build({ ...hello, backends: [backend, backend] }),
		).rejects.toThrow(
			'0.json#/backends/1/id repeats "example" from /backends/0/id',
		);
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
