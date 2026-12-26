import {
	checkExecutionEvidence,
	type ParsedExecutionEvidence,
	parseExecutionEvidence,
} from "./_generated/cue/data_models/parse.js";

export { parseExecutionEvidence };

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
