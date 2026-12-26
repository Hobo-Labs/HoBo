import {
	type CommandModule,
	componentHostExecution,
	createPlanCommand,
	loadBindleDefinition,
	type YardRuntime,
} from "@hobo/commands";
import type { ParsedExecutionEvidence } from "@hobo/core/execution-evidence";
import {
	parseExecutionEvidence,
	UNKNOWN_EXECUTION,
} from "@hobo/core/execution-evidence-schemas";
import { bindleRuntimes } from "./broker-runtime.js";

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

export function createLabelledPlanCommand(
	runtime: YardRuntime,
	execution: ParsedExecutionEvidence,
): CommandModule<"plan"> {
	const plan = createPlanCommand({ runtime, execution });
	if (execution.mode !== "emulator") return plan;
	const containers = createPlanCommand({
		runtime,
		execution: componentHostExecution("oci"),
	});
	return {
		...plan,
		run: async (input) => {
			const { projectDir, cwd } = input.context;
			const definition = await loadBindleDefinition(projectDir ?? cwd).catch(
				() => null,
			);
			return definition && bindleRuntimes(definition).includes("oci")
				? containers.run(input)
				: plan.run(input);
		},
	};
}
