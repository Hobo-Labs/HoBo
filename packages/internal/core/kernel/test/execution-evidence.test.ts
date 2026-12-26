import { describe, expect, it } from "vitest";
import {
	type ExecutionAvailability,
	type ExecutionEvidence,
	executionLabels,
	executionStatus,
	LIVE_RUN_WINDOW_MS,
	type LiveRun,
} from "../src/execution-evidence.js";
import {
	parseExecutionEvidence,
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
