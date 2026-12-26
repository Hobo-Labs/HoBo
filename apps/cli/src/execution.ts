import { componentHostExecution } from "@hobo/commands";
import type { ParsedExecutionEvidence } from "@hobo/core/execution-evidence";
import {
	parseExecutionEvidence,
	UNKNOWN_EXECUTION,
} from "@hobo/core/execution-evidence-schemas";

export const LIVE_EXECUTION = parseExecutionEvidence({
	mode: "live",
	availability: "available",
});
export const SIMULATED_EXECUTION = parseExecutionEvidence({
	mode: "simulation",
	availability: "available",
});

export function composedExecution(selected: {
	readonly approvedContainers: boolean;
	readonly live: boolean;
	readonly fixture: boolean;
	readonly delivery: boolean;
}): ParsedExecutionEvidence {
	if (selected.approvedContainers) return componentHostExecution("oci");
	if (selected.live) return LIVE_EXECUTION;
	if (selected.delivery) return UNKNOWN_EXECUTION;
	return selected.fixture
		? SIMULATED_EXECUTION
		: componentHostExecution("local");
}
