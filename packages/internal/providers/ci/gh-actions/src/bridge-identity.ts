import type { Account, Connection, Lease } from "@hobo/ci-core";
import type { GithubRun } from "./github.js";
import { bridgeRequest, githubCiProviders } from "./provider-contracts.js";
import { servedRunnerLabel } from "./runner-labels.js";

export function bridgeLabel(
	lease: Lease,
	labels: readonly string[],
	offer: Account["offers"][number],
) {
	const label = servedRunnerLabel(labels) ?? bridgeRequest(labels)?.label;
	if (
		!label ||
		(lease.requestedLabel && lease.requestedLabel.toLowerCase() !== label)
	)
		return undefined;
	return githubCiProviders
		.get(offer.provider)
		?.workflowBridge(offer, labels, lease.machine !== undefined)
		? label
		: undefined;
}

export function trustedOriginal(
	run: GithubRun,
	connection: Connection,
): boolean {
	return (
		!connection.isolatedOnly &&
		run.repository.id === connection.repositoryId &&
		run.repository.private &&
		run.head_repository?.id === connection.repositoryId &&
		connection.allowedEvents.includes(run.event) &&
		connection.allowedRefs.includes(`refs/heads/${run.head_branch}`)
	);
}

export function trustedHost(
	run: GithubRun,
	connection: Connection,
	lease: Lease,
): boolean {
	return (
		!connection.isolatedOnly &&
		run.actor.id === connection.dispatcherActorId &&
		run.repository.id === lease.repositoryId &&
		(run.repository.private || connection.publicRepositoryAcknowledged) &&
		run.head_repository?.id === lease.repositoryId &&
		run.event === "workflow_dispatch" &&
		run.run_attempt === 1 &&
		run.head_sha === connection.bridgeSha &&
		run.path.split("@")[0] ===
			`.github/workflows/${connection.bridgeWorkflow}` &&
		run.display_title === `HoBo lease ${lease.id}`
	);
}
