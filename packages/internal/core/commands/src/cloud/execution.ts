import type { CommandResult } from "@hobo/cli-shell";
import {
	executionLabels,
	executionStatus,
	type ParsedExecutionEvidence,
} from "@hobo/core/execution-evidence";
import { parseExecutionEvidence } from "@hobo/core/execution-evidence-schemas";
import type { CommandModule } from "../shell/registry.js";

export type ExecutionVerb = "plan" | "up" | "down" | "dev";

const LOCAL_EMULATOR = parseExecutionEvidence({
	mode: "emulator",
	availability: "available",
});
const LOCAL_CONTAINERS = parseExecutionEvidence({
	mode: "local",
	availability: "available",
});
const NEEDS_ACCOUNT = parseExecutionEvidence({
	mode: "live",
	availability: "credential-required",
});

export function componentHostExecution(
	componentHost: string,
): ParsedExecutionEvidence {
	return componentHost === "oci" ? LOCAL_CONTAINERS : LOCAL_EMULATOR;
}

function executionLine(
	verb: ExecutionVerb,
	result: CommandResult,
	execution: ParsedExecutionEvidence,
): string {
	const label = executionLabels[executionStatus(execution, Date.now())];
	return verb === "plan" || result.data?.whatIf === true
		? `Preview only, nothing changed. Execution: ${label}.`
		: `Execution: ${label}.`;
}

export function withExecution<V extends ExecutionVerb>(
	verb: V,
	command: CommandModule<V>,
	executionOf: (result: CommandResult) => ParsedExecutionEvidence | undefined,
): CommandModule<V> {
	return {
		...command,
		run: async (input) => {
			const result = await command.run(input);
			if (result.data?.execution !== undefined) return result;
			const execution =
				result.code === "HOBO_HOSTING_SESSION_REQUIRED"
					? NEEDS_ACCOUNT
					: result.ok
						? executionOf(result)
						: undefined;
			if (!execution) return result;
			return labelExecution(verb, result, execution);
		},
	};
}

export function labelExecution(
	verb: ExecutionVerb,
	result: CommandResult,
	execution: ParsedExecutionEvidence,
): CommandResult {
	return {
		...result,
		message: [result.message, executionLine(verb, result, execution)]
			.filter(Boolean)
			.join("\n"),
		data: { ...result.data, execution: { ...execution } },
	};
}
