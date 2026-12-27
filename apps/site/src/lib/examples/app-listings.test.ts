import {
	parseTestRun,
	readExecutionEvidence,
} from "@hobo/core/execution-evidence-schemas";
import type { JsonObject } from "@hobo/core/json";
import { buildAppCatalog } from "@hobo/example-try-site/app-catalog.ts";
import starter from "@hobo/example-try-site/community-starter/listing.json" with {
	type: "json",
};
import { describe, expect, it } from "vitest";
import {
	backendFeatures,
	communityFacts,
	developerFacts,
	evidenceNote,
	loadListings,
	runNotes,
	splitListings,
} from "./app-listings.js";

const run = {
	url: "https://github.com/hobo-labs/hobo/actions/runs/42",
	revision: "a".repeat(40),
	target: "vercel",
	date: "2026-12-20",
	outcome: "passed",
};

it.each([
	["available", "Live"],
	["credential-required", "Needs your account"],
	["unsupported", "Not supported"],
	["unknown", "Not known"],
])("keeps %s in view beside the last test", (availability, label) => {
	expect(
		evidenceNote(readExecutionEvidence({ mode: "live", availability, run })),
	).toBe(label);
});

const version = `sha256:${"b".repeat(64)}` as const;
const openStep = (verdict: string, reason: string) => ({ verdict, reason });
const tested = {
	mode: "browser",
	revision: "a".repeat(40),
	version,
	target: "browser",
	date: "2026-12-20",
	durationMs: 900,
	artifacts: [`station.js@sha256:${"c".repeat(64)}`],
	resources: {
		scope: "All processes of the test browser",
		samples: 4,
		memoryMb: { min: 200, spread: 40 },
		cpuPercent: { min: 5, spread: 0 },
	},
	steps: {
		probe: { verdict: "passed", result: "The app opened.", durationMs: 5 },
		firstUse: { verdict: "passed", result: "It said hello.", durationMs: 5 },
		backup: openStep("not-applicable", "The app stores nothing."),
		restore: openStep("never-run", "Nobody tried it."),
		teardown: { verdict: "passed", result: "It closed.", durationMs: 5 },
	},
};
const notes = (run?: JsonObject) =>
	runNotes({
		id: "browser",
		evidence: readExecutionEvidence({
			mode: "browser",
			availability: "available",
		}),
		version,
		...(run && { run: parseTestRun(run) }),
	});

describe("runNotes", () => {
	it("shows what a passing run measured and which steps it skipped", () => {
		expect(notes(tested)).toEqual([
			{
				text: "Test: Passed, 2026-12-20, revision aaaaaaaaaaaa",
				passedOn: "2026-12-20",
			},
			{
				text: "Start passed, first use passed, backup not applicable, restore never run, cleanup passed.",
			},
			{ text: "First result: It said hello." },
			{
				text: "Measured: 200–240 MB of memory and 5% of one CPU. All processes of the test browser.",
			},
		]);
	});

	it("says never run without a run", () => {
		expect(notes()).toEqual([{ text: "Test: Never run" }]);
	});

	it("claims no result for another version or a run that skipped first use", () => {
		expect(notes({ ...tested, version: `sha256:${"d".repeat(64)}` })).toEqual([
			{
				text: "Test: Not run since the app changed, 2026-12-20, revision aaaaaaaaaaaa",
			},
		]);
		const serverOnly = notes({
			...tested,
			steps: {
				...tested.steps,
				firstUse: openStep("never-run", "Only the server ran."),
			},
		});
		expect(serverOnly[0]).toEqual({
			text: "Test: Not fully tested, 2026-12-20, revision aaaaaaaaaaaa",
		});
		expect(serverOnly[2]).toEqual({ text: "First use: Only the server ran." });
	});
});

it("describes an app the page can’t run and never lists it as runnable", async () => {
	const { runnable } = await loadListings();
	const [first] = runnable;
	if (!first) throw new Error("The page lists no app.");
	const page = { ...first.app.page, anchor: "elsewhere" };
	const deployable = { ...first.app, page };
	const targets = deployable.targets.map((target) => ({
		...target,
		deploy: false,
	}));
	const undeployable = { ...deployable, targets };
	expect(splitListings([first.app, undeployable])).toEqual({
		runnable: [first],
		described: [{ anchor: "elsewhere", app: undeployable }],
		community: [],
	});
	expect(() => splitListings([deployable])).toThrow("#elsewhere");
	const reserved = { ...undeployable, page: { ...page, anchor: "sandbox" } };
	expect(() => splitListings([reserved])).toThrow("#sandbox");
});

const directory = "examples/try-site/community/my-app";
const { community } = await buildAppCatalog(
	[],
	async () => undefined,
	{ runs: [], digestSource: async () => "b".repeat(64) },
	[
		{
			directory,
			files: [`${directory}/listing.json`, `${directory}/app/index.html`],
			refused: [],
			text: JSON.stringify(starter),
		},
	],
);
const [contributed] = community;
if (!contributed) throw new Error("The catalog dropped the starter.");

it("tells people how to install and remove a community app", () => {
	const facts = new Map(communityFacts(contributed));
	expect(facts.get("Install it")).toEqual([
		"pnpm hobo up --cwd 'examples/try-site/community/my-app/app'",
	]);
	expect(facts.get("Remove it")).toEqual([
		"pnpm hobo down --cwd 'examples/try-site/community/my-app/app'",
	]);
	expect(facts.get("Health check")).toEqual(["This computer: / answers 200"]);
	expect(facts.get("Where it runs")).toContainEqual({
		text: "Test: Never run",
	});
});

it("keeps community apps apart from HoBo's own", () => {
	expect(splitListings([], [contributed])).toEqual({
		runnable: [],
		described: [],
		community: [contributed],
	});
	expect(() => splitListings([], [{ ...contributed, id: "gateway" }])).toThrow(
		"#gateway",
	);
});

it("gives a working feature its run and a missing one its next step", () => {
	const source = { url: "https://example.com/docs", read: "2026-12-26" };
	const software: [string, ...string[]] = ["Example 1.0", "Other 2.0"];
	const works = {
		status: "local",
		how: "Rows in a database.",
		source,
		run: { date: "2026-12-25", software },
	} as const;
	const lacks = {
		status: "planned",
		how: "Offered, but not connected.",
		source,
		next: "Connect it.",
	} as const;
	const features = backendFeatures({
		id: "example",
		name: "Example",
		summary: "An example.",
		sql: works,
		authentication: { ...works, status: "live" },
		files: lacks,
		realtime: { ...lacks, status: "unsupported" },
	});
	expect(
		features.map(({ name, label, detail }) => [name, label, detail]),
	).toEqual([
		[
			"SQL",
			"works on your computer",
			"Checked on 2026-12-25 with Example 1.0, Other 2.0.",
		],
		[
			"Sign-in",
			"works on the hosted service",
			"Checked on 2026-12-25 with Example 1.0, Other 2.0.",
		],
		["Files", "planned", "Next step: Connect it."],
		["Realtime", "not supported", "Next step: Connect it."],
	]);
});

describe("developerFacts", () => {
	it("adds nothing to an app without a developer section", async () => {
		const { runnable } = await loadListings();
		expect(runnable.flatMap(({ app }) => developerFacts(app))).toEqual([]);
	});

	it("shows answers, fixes and each provider’s claim deadline", async () => {
		const { described } = await loadListings();
		const sql = described.find(({ app }) => app.id === "sql-api")?.app;
		if (!sql?.developer) throw new Error("The SQL API has no listing.");
		const facts = new Map(developerFacts(sql));
		const [endpoint] = sql.developer.endpoints;
		const [failure] = sql.developer.failures;
		expect(facts.get("Answers to expect")?.[0]).toBe(
			`${endpoint.request} → ${endpoint.result}`,
		);
		expect(facts.get("If it fails")?.[0]).toContain(failure.fix);
		expect(facts.get("If you use the hosted recipe")).toEqual([
			"Cloudflare: claim it within 60 minutes. If you don’t, Cloudflare deletes it.",
			"Neon: claim it within 24 hours. If you don’t, it stays until Neon deletes it.",
		]);
		expect(facts.get("Clean up")).toEqual(sql.developer.cleanup);
	});
});
