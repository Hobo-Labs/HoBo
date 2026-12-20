import {
	accessEnded,
	alreadyGone,
	providerIssuedId,
	type RevocationOutcome,
	revocationFromStatus,
	revocationUnknown,
} from "@hobo/core/revocation";
import type { GithubTransport } from "./github.js";

const RUNNER_DELETED = [204] as const;

export async function deleteGithubRunner(
	github: GithubTransport,
	installationId: number,
	runnerScope: string,
	runnerId: number,
): Promise<RevocationOutcome> {
	if (!Number.isInteger(runnerId) || runnerId <= 0)
		return revocationUnknown(`GitHub issued no runner id (${runnerId})`);
	const id = providerIssuedId(String(runnerId));
	try {
		const response = await github.request(
			installationId,
			`${runnerScope}/actions/runners/${runnerId}`,
			"DELETE",
		);
		await response.body?.cancel();
		return revocationFromStatus(id, response.status, RUNNER_DELETED);
	} catch (error) {
		return revocationUnknown(
			`deleting runner ${runnerId} failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function deregisterGithubRunner(
	github: GithubTransport,
	installationId: number,
	repository: string,
	runnerId: number,
): Promise<RevocationOutcome> {
	return deleteGithubRunner(
		github,
		installationId,
		`/repos/${repository}`,
		runnerId,
	);
}

export type OneJobRunnerRecord = Readonly<{
	id: number;
	status: string;
	runner_id?: number | null | undefined;
}>;

export function oneJobRunnerOutcome(
	outcome: RevocationOutcome,
	runnerId: number,
	job: OneJobRunnerRecord,
): RevocationOutcome {
	if (accessEnded(outcome)) return outcome;
	if (job.status !== "completed" || job.runner_id !== runnerId) return outcome;
	return alreadyGone(
		providerIssuedId(String(runnerId)),
		`GitHub reports job ${job.id} completed on one-job runner ${runnerId}`,
	);
}
