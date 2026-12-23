import type { JsonValue } from "./json.js";

const phases = ["Preparing", "Starting", "Checking", "Ready"] as const;
export type LocalStartPhase = (typeof phases)[number];
export type LocalWorkerPhase = Extract<
	LocalStartPhase,
	"Starting" | "Checking"
>;

export function isLocalWorkerPhase(
	value: JsonValue | undefined,
): value is LocalWorkerPhase {
	return value === "Starting" || value === "Checking";
}

export function advancingPhases<Phase extends LocalStartPhase>(
	report: (phase: Phase) => void,
) {
	let reached = -1;
	return (phase: Phase) => {
		const next = phases.indexOf(phase);
		if (next <= reached) return;
		reached = next;
		report(phase);
	};
}
