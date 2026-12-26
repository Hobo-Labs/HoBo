import type { Connection } from "@hobo/ci-core";
import { relayJobKey } from "./relay-cache/lease-id.js";
import type { LabelJobObservation } from "./relay-cache/placement-ledger.js";
import { servedRunnerLabel } from "./runner-labels.js";

export const HOBO_HOST_RUN = /^HoBo lease ([a-f0-9-]{36})$/;

function isLabelJobStatus(
	status: string,
): status is LabelJobObservation["status"] {
	return ["queued", "in_progress", "completed"].includes(status);
}

type LabelJobConnection = Pick<
	Connection,
	"accountId" | "repositoryId" | "bridgeWorkflow" | "dispatcherActorId"
>;

type LabelJobRun = Readonly<{
	display_title?: string | undefined;
	event?: string | undefined;
	path?: string | undefined;
	actor?: Readonly<{ id: number }> | null | undefined;
	repository?: Readonly<{ private: boolean }> | undefined;
}>;

function isBridgeRun(
	connection: LabelJobConnection,
	run: LabelJobRun,
): boolean {
	return (
		HOBO_HOST_RUN.test(run.display_title ?? "") &&
		run.event === "workflow_dispatch" &&
		run.actor?.id === connection.dispatcherActorId &&
		run.path?.split("@")[0] === `.github/workflows/${connection.bridgeWorkflow}`
	);
}

export function labelJobOf(
	connection: LabelJobConnection,
	run: LabelJobRun,
	job: Readonly<{
		id: number;
		run_id: number;
		run_attempt?: number | undefined;
		status: string;
		labels?: readonly string[] | undefined;
		runner_name?: string | null | undefined;
		started_at?: string | null | undefined;
		completed_at?: string | null | undefined;
	}>,
): LabelJobObservation | undefined {
	const labels = job.labels ?? [];
	const { status } = job;
	if (
		isBridgeRun(connection, run) ||
		servedRunnerLabel(labels) ||
		!isLabelJobStatus(status)
	)
		return undefined;
	return {
		accountId: connection.accountId,
		jobKey: relayJobKey({
			repositoryId: connection.repositoryId,
			jobId: job.id,
			runAttempt: job.run_attempt ?? 1,
		}),
		runId: job.run_id,
		labels,
		status,
		startedAt: job.runner_name ? (job.started_at ?? undefined) : undefined,
		completedAt: job.completed_at ?? undefined,
		publicRepository: run.repository?.private === false,
	};
}
