import {
	type ExecutionAvailability,
	type ExecutionStatus,
	executionLabels,
	executionStatus,
	type LiveRun,
	type ParsedExecutionEvidence,
} from "@hobo/core/execution-evidence";
import { readExecutionEvidence } from "@hobo/core/execution-evidence-schemas";
import type { ExampleDeployKind } from "./catalog-contract.js";

const liveRuns: Readonly<Record<string, LiveRun>> = {};

export function targetExecution(
	target: string,
	availability: ExecutionAvailability,
	runs = liveRuns,
): ParsedExecutionEvidence {
	const run = runs[target];
	return readExecutionEvidence(
		target === "browser"
			? { mode: "browser", availability }
			: { mode: "live", availability, ...(run && { run }) },
	);
}

export function providerExecution(
	provider: string,
	{ local, ready }: { readonly local: boolean; readonly ready: boolean },
): ParsedExecutionEvidence {
	return local
		? readExecutionEvidence({ mode: "local", availability: "available" })
		: targetExecution(provider, ready ? "available" : "credential-required");
}

export const deployExecution = {
	"browser-wit": readExecutionEvidence({
		mode: "browser",
		availability: "available",
	}),
	"local-bridge": readExecutionEvidence({
		mode: "local",
		availability: "available",
	}),
} satisfies Record<ExampleDeployKind, ParsedExecutionEvidence>;

const details = {
	simulation: "Nothing is deployed.",
	browser: "The app runs in this tab.",
	emulator: "Your computer stands in for the cloud service.",
	local: "Requests go to a server on this computer.",
	"live-verified": "",
	"live-stale": "The last passing test is more than 30 days old.",
	"live-unverified":
		"HoBo has no recorded test of this target from the last 30 days.",
	"credential-required": "Set up your account before using this target.",
	unsupported: "This target can’t run the app from this browser.",
	unknown: "HoBo can’t tell how this target runs the app.",
} as const satisfies Record<ExecutionStatus, string>;

export function describeExecution(
	evidence: ParsedExecutionEvidence,
	nowMs: number,
) {
	const status = executionStatus(evidence, nowMs);
	const run =
		status === "live-verified" && evidence.mode === "live"
			? evidence.run
			: undefined;
	return {
		label: executionLabels[status],
		detail: run
			? `Passed on ${run.target}, ${run.date}, revision ${run.revision.slice(0, 12)}.`
			: details[status],
		runUrl: run?.url,
	};
}
