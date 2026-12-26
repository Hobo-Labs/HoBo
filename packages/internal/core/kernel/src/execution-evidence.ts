import type {
	ParsedExecutionEvidence,
	ParsedTestRun,
} from "./_generated/cue/data_models/parse.js";
import type {
	LiveRun,
	NonLiveExecution,
	RunVersion,
	TestRun,
} from "./_generated/cue/data_models/types.js";
import { isFresh } from "./freshness.js";

export type {
	ParsedExecutionEvidence,
	ParsedTestRun,
} from "./_generated/cue/data_models/parse.js";
export type {
	ExecutionAvailability,
	ExecutionEvidence,
	LiveRun,
	MeasuredRange,
	RunStep,
	RunSteps,
	TestRun,
} from "./_generated/cue/data_models/types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export const LIVE_RUN_WINDOW_MS = 30 * DAY_MS;

export type ExecutionStatus =
	| NonLiveExecution["mode"]
	| "live-verified"
	| "live-stale"
	| "live-unverified"
	| "credential-required"
	| "unsupported";

export const executionLabels = {
	simulation: "Simulation",
	browser: "Runs in this browser",
	emulator: "Local emulator",
	local: "Runs on this computer",
	"live-verified": "Live, verified",
	"live-stale": "Live, last check expired",
	"live-unverified": "Live, not verified",
	"credential-required": "Needs your account",
	unsupported: "Not supported",
	unknown: "Not known",
} as const satisfies Readonly<Record<ExecutionStatus, string>>;

export function isLiveRunCurrent(
	run: Pick<LiveRun, "date">,
	nowMs: number,
): boolean {
	return isFresh(Date.parse(run.date), nowMs, LIVE_RUN_WINDOW_MS, DAY_MS);
}

export function executionStatus(
	evidence: ParsedExecutionEvidence,
	nowMs: number,
): ExecutionStatus {
	if (evidence.availability !== "available") return evidence.availability;
	if (evidence.mode !== "live") return evidence.mode;
	if (!evidence.run) return "live-unverified";
	if (isLiveRunCurrent(evidence.run, nowMs)) return "live-verified";
	return Date.parse(evidence.run.date) > nowMs
		? "live-unverified"
		: "live-stale";
}

export type RunVerdict =
	| "passed"
	| "failed"
	| "unverified"
	| "other-version"
	| "never-run";

export type RunStatus = RunVerdict | "stale";

export type RunSubject = {
	readonly mode: ParsedExecutionEvidence["mode"];
	readonly target: string;
	readonly version: RunVersion;
};

export const runLabels = {
	passed: "Passed",
	failed: "Failed",
	unverified: "Not fully tested",
	stale: "Last check expired",
	"other-version": "Not run since the app changed",
	"never-run": "Never run",
} as const satisfies Readonly<Record<RunStatus, string>>;

export const stepLabels = {
	passed: "passed",
	failed: "failed",
	"never-run": "never run",
	"not-applicable": "not applicable",
} as const satisfies Readonly<
	Record<TestRun["steps"]["probe"]["verdict"], string>
>;

export function runVerdict(
	run: ParsedTestRun | undefined,
	subject: RunSubject,
): RunVerdict {
	if (!run || run.mode !== subject.mode || run.target !== subject.target)
		return "never-run";
	if (run.version !== subject.version) return "other-version";
	const { probe, firstUse, backup, restore, teardown } = run.steps;
	const steps = [probe, firstUse, backup, restore, teardown];
	if (steps.some(({ verdict }) => verdict === "failed")) return "failed";
	return run.artifacts.length > 0 &&
		[probe, firstUse, teardown].every(({ verdict }) => verdict === "passed")
		? "passed"
		: "unverified";
}

export function runStatus(
	run: ParsedTestRun | undefined,
	subject: RunSubject,
	nowMs: number,
): RunStatus {
	const verdict = runVerdict(run, subject);
	if (!run || verdict !== "passed" || isLiveRunCurrent(run, nowMs))
		return verdict;
	return Date.parse(run.date) > nowMs ? "unverified" : "stale";
}

export function verifiedLiveRun(
	run: ParsedTestRun | undefined,
	subject: RunSubject,
): LiveRun | undefined {
	if (run?.mode !== "live" || !run.url || runVerdict(run, subject) !== "passed")
		return undefined;
	const { url, revision, target, date } = run;
	return { url, revision, target, date, outcome: "passed" };
}
