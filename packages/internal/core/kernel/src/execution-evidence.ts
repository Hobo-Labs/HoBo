import type { ParsedExecutionEvidence } from "./_generated/cue/data_models/parse.js";
import type {
	LiveRun,
	NonLiveExecution,
} from "./_generated/cue/data_models/types.js";
import { isFresh } from "./freshness.js";

export type { ParsedExecutionEvidence } from "./_generated/cue/data_models/parse.js";
export type {
	ExecutionAvailability,
	ExecutionEvidence,
	LiveRun,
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
