import { readExecutionEvidence } from "@hobo/core/execution-evidence-schemas";
import { expect, it } from "vitest";
import {
	backendFeatures,
	evidenceNote,
	loadListings,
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
	).toBe(`${label}, last tested on 2026-12-20, revision aaaaaaaaaaaa`);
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
	});
	expect(() => splitListings([deployable])).toThrow("#elsewhere");
	const reserved = { ...undeployable, page: { ...page, anchor: "sandbox" } };
	expect(() => splitListings([reserved])).toThrow("#sandbox");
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
