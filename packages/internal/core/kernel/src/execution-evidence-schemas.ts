import {
	checkExecutionEvidence,
	checkTestRun,
	type ParsedExecutionEvidence,
	parseExecutionEvidence,
	parseTestRun,
} from "./_generated/cue/data_models/parse.js";

export { checkTestRun, parseExecutionEvidence, parseTestRun };

export const UNKNOWN_EXECUTION = parseExecutionEvidence({
	mode: "unknown",
	availability: "unknown",
});

export function readExecutionEvidence(
	value: Parameters<typeof checkExecutionEvidence>[0],
): ParsedExecutionEvidence {
	const checked = checkExecutionEvidence(value);
	return checked.ok ? checked.value : UNKNOWN_EXECUTION;
}
