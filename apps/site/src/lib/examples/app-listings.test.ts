import {
	parseTestRun,
	readExecutionEvidence,
} from "@hobo/core/execution-evidence-schemas";
import type { JsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import { evidenceNote, runNotes } from "./app-listings.js";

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
		name: "This browser",
		offer: "Try it",
		deploy: true,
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
