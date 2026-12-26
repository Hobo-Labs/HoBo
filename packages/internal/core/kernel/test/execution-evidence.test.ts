import { describe, expect, it } from "vitest";
import {
	type ExecutionAvailability,
	type ExecutionEvidence,
	executionLabels,
	executionStatus,
	LIVE_RUN_WINDOW_MS,
	type LiveRun,
	type RunSubject,
	runStatus,
	type TestRun,
	verifiedLiveRun,
} from "../src/execution-evidence.js";
import {
	checkTestRun,
	parseExecutionEvidence,
	parseTestRun,
	readExecutionEvidence,
} from "../src/execution-evidence-schemas.js";

const run = {
	url: "https://github.com/hobo-labs/hobo/actions/runs/42",
	revision: "a".repeat(40),
	target: "disposable-stage",
	date: "2026-12-01",
	outcome: "passed",
} as const satisfies LiveRun;
const checkedMs = Date.parse(run.date);
const nowMs = checkedMs + 60_000;

const label = (
	value: Parameters<typeof readExecutionEvidence>[0],
	now = nowMs,
) => executionLabels[executionStatus(readExecutionEvidence(value), now)];

describe("execution evidence", () => {
	it.each<[ExecutionEvidence["mode"], ExecutionAvailability, string]>([
		["simulation", "available", "Simulation"],
		["browser", "available", "Runs in this browser"],
		["emulator", "available", "Local emulator"],
		["local", "available", "Runs on this computer"],
		["live", "available", "Live, not verified"],
		["live", "credential-required", "Needs your account"],
		["live", "unsupported", "Not supported"],
		["live", "unknown", "Not known"],
		["browser", "unsupported", "Not supported"],
		["emulator", "unknown", "Not known"],
		["unknown", "available", "Not known"],
	])("labels %s with availability %s as %s", (mode, availability, expected) => {
		expect(label({ mode, availability })).toBe(expected);
	});

	it("keeps the verified label only while a passing run is current", () => {
		const evidence = { mode: "live", availability: "available", run };
		expect(label(evidence)).toBe("Live, verified");
		expect(label(evidence, checkedMs + LIVE_RUN_WINDOW_MS - 1)).toBe(
			"Live, verified",
		);
		expect(label(evidence, checkedMs + LIVE_RUN_WINDOW_MS)).toBe(
			"Live, last check expired",
		);
	});

	it("accepts today's date ahead of UTC and no date further ahead", () => {
		const evidence = { mode: "live", availability: "available", run };
		const dayMs = 24 * 60 * 60 * 1000;
		expect(label(evidence, checkedMs - dayMs)).toBe("Live, verified");
		expect(label(evidence, checkedMs - dayMs - 1)).toBe("Live, not verified");
	});

	it.each(["url", "revision", "target", "date", "outcome"] as const)(
		"reads a run without its %s as unknown",
		(field) => {
			const { [field]: _, ...partial } = run;
			expect(
				label({ mode: "live", availability: "available", run: partial }),
			).toBe("Not known");
		},
	);

	it("refuses an account requirement on anything but a live target", () => {
		expect(() =>
			parseExecutionEvidence({
				mode: "simulation",
				availability: "credential-required",
			}),
		).toThrow("ExecutionEvidence");
	});

	it("refuses a failed run and a run attached to anything but a live target", () => {
		expect(() =>
			parseExecutionEvidence({
				mode: "live",
				availability: "available",
				run: { ...run, outcome: "failed" },
			}),
		).toThrow("ExecutionEvidence");
		expect(() =>
			parseExecutionEvidence({
				mode: "emulator",
				availability: "available",
				run,
			}),
		).toThrow("ExecutionEvidence");
	});
});

const passed = (result: string) =>
	({ verdict: "passed", result, durationMs: 20 }) as const;
const open = (verdict: "failed" | "never-run" | "not-applicable") => ({
	verdict,
	reason: "The run stopped before this step.",
});
const version = `sha256:${"b".repeat(64)}`;
const testRun = {
	mode: "live",
	url: run.url,
	revision: run.revision,
	version,
	target: "vercel",
	date: run.date,
	durationMs: 90_000,
	artifacts: [`nod-server:1.2.0@sha256:${"c".repeat(64)}`],
	resources: {
		scope: "The app container",
		samples: 12,
		memoryMb: { min: 180, spread: 60 },
		cpuPercent: { min: 0, spread: 140 },
	},
	steps: {
		probe: passed("/health answered 200"),
		firstUse: passed("Nod answered the first message"),
		backup: open("not-applicable"),
		restore: open("not-applicable"),
		teardown: passed("Nothing was left running"),
	},
} satisfies TestRun;
const subject: RunSubject = { mode: "live", target: "vercel", version };
const withSteps = (steps: Partial<TestRun["steps"]>) => ({
	...testRun,
	steps: { ...testRun.steps, ...steps },
});

describe("recorded test runs", () => {
	it.each<[string, object, Partial<RunSubject>, number, string]>([
		["green", testRun, {}, nowMs, "passed"],
		[
			"a failed restore",
			withSteps({ restore: open("failed") }),
			{},
			nowMs,
			"failed",
		],
		[
			"a server that answered with no first use",
			withSteps({ firstUse: open("never-run") }),
			{},
			nowMs,
			"unverified",
		],
		[
			"a pass that names no artifact",
			{ ...testRun, artifacts: [] },
			{},
			nowMs,
			"unverified",
		],
		[
			"a first use called not applicable",
			withSteps({ firstUse: open("not-applicable") }),
			{},
			nowMs,
			"unverified",
		],
		[
			"a skipped teardown",
			withSteps({ teardown: open("never-run") }),
			{},
			nowMs,
			"unverified",
		],
		[
			"another version",
			testRun,
			{ version: `sha256:${"d".repeat(64)}` },
			nowMs,
			"other-version",
		],
		["another target", testRun, { target: "netlify" }, nowMs, "never-run"],
		["another mode", testRun, { mode: "local" }, nowMs, "never-run"],
		["past freshness", testRun, {}, checkedMs + LIVE_RUN_WINDOW_MS, "stale"],
		[
			"a failure past freshness",
			withSteps({ probe: open("failed") }),
			{},
			checkedMs + LIVE_RUN_WINDOW_MS,
			"failed",
		],
		[
			"a date ahead of the clock",
			testRun,
			{},
			checkedMs - 2 * 24 * 60 * 60 * 1000,
			"unverified",
		],
	])("reads %s", (_, value, change, now, expected) => {
		expect(runStatus(parseTestRun(value), { ...subject, ...change }, now)).toBe(
			expected,
		);
	});

	it("reads no record as never run", () => {
		expect(runStatus(undefined, subject, nowMs)).toBe("never-run");
	});

	it("makes a live badge only from a passing live run of the same version", () => {
		expect(verifiedLiveRun(parseTestRun(testRun), subject)).toEqual({
			...run,
			target: "vercel",
		});
		const local = parseTestRun({ ...testRun, mode: "local" });
		expect(verifiedLiveRun(local, { ...subject, mode: "local" })).toBe(
			undefined,
		);
		const serverOnly = withSteps({ firstUse: open("never-run") });
		expect(verifiedLiveRun(parseTestRun(serverOnly), subject)).toBe(undefined);
	});

	it("accepts an image from a registry on its own port", () => {
		const artifacts = [`localhost:5000/nod:1.2.0@sha256:${"c".repeat(64)}`];
		expect(checkTestRun({ ...testRun, artifacts }).ok).toBe(true);
	});

	it.each<[string, object]>([
		["a live run nobody can open", { url: undefined }],
		["an image without a digest", { artifacts: ["nod-server:latest"] }],
		["markup", withSteps({ probe: passed("<b>answered</b>") })],
		["a private field", { host: "10.0.0.4" }],
	])("refuses %s", (_, change) => {
		const { url, ...rest } = { ...testRun, ...change };
		expect(checkTestRun(url ? { url, ...rest } : rest).ok).toBe(false);
	});
});
