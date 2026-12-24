import { ReconcileStatus } from "@hobo/cd-core";
import {
	collectStream,
	type DeploymentAccessScope,
	type DeploymentChangeSet,
	type DeploymentPlan,
	desiredSpecHash,
	parseDeploymentMode,
	planDeploymentChangesFromRecorded,
	type RecordedResource,
	readAccessibleDeployment,
} from "@hobo/control-plane";
import {
	campIdOf,
	type YardDelivery,
	type YardRuntime,
} from "@hobo/deployment-client";

export async function deliveryResources(
	delivery: YardDelivery,
	store: YardRuntime["store"],
	deploymentId: string,
	scope: DeploymentAccessScope,
): Promise<ReadonlyMap<string, RecordedResource>> {
	const recordedHistory = await collectStream(
		store,
		`deployment:${deploymentId}`,
	);
	if (
		recordedHistory.length > 0 &&
		(await readAccessibleDeployment(store, deploymentId, scope)).length === 0
	)
		return new Map();
	const campId = campIdOf(delivery.campFor?.(deploymentId) ?? deploymentId);
	const current = await delivery.cd.desired.current(campId);
	if (!current) return new Map();
	const observation = await delivery.cd.desired.status(campId);
	if (
		!observation ||
		observation.setId !== current.setId ||
		observation.status !== ReconcileStatus.CONVERGED
	)
		throw new Error(
			"the current CD deployment has no converged observation to preview",
		);
	const resolved = await delivery.cd.desired.resolved(current);
	const plans = new Map(
		resolved.plan.resources.map((resource) => [resource.name, resource]),
	);
	const recorded = new Map<string, RecordedResource>();
	for (const resource of observation.resources) {
		if (resource.driftKind.split(":")[0] === "deleted") continue;
		const plan = plans.get(resource.resource);
		const record: RecordedResource = plan
			? {
					resourceId: resource.resource,
					state: resource.healthy ? "Provisioned" : "Failed",
					plan,
					specHash: desiredSpecHash(plan),
				}
			: { resourceId: resource.resource, state: "Failed" };
		recorded.set(resource.resource, record);
	}
	return recorded;
}

export function upWhatIf(
	recorded: ReadonlyMap<string, RecordedResource>,
	plan: DeploymentPlan,
	mode: string | null | undefined,
): DeploymentChangeSet {
	return planDeploymentChangesFromRecorded(
		plan,
		recorded,
		parseDeploymentMode(mode),
	);
}

export function downWhatIf(
	recorded: ReadonlyMap<string, RecordedResource>,
): string[] {
	return [...recorded.values()]
		.filter((resource) => resource.state !== "Destroyed")
		.map((resource) => resource.resourceId)
		.sort();
}

export function changeSummaryLine(changes: DeploymentChangeSet): string {
	const { summary } = changes;
	const line = `+${summary.create} ~${summary.update} -${summary.delete} =${summary["no-op"]}`;
	return summary.retain > 0 ? `${line} (retain ${summary.retain})` : line;
}
