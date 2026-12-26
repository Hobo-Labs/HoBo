import type { EventStore } from "@hobo/core";
import {
	type RecordedResource,
	recordedResources,
} from "../orchestrator/desired-state.js";
import {
	type DeploymentAccessScope,
	foldDeploymentOwnership,
	mayAccessDeployment,
} from "../orchestrator/ownership.js";
import { requiresRecoveryEvidence } from "../orchestrator/recovery-evidence.js";
import { hasUnresolvedReconciliation } from "../orchestrator/resource-actor.js";
import { collectStream } from "../store/index.js";

export type ProjectResource = Readonly<{
	name: string;
	kind?: string;
	provider?: string;
	holdsData: boolean;
}>;

export type ProjectInventory = Readonly<{
	standing: "none" | "held" | "other-holder";
	resources: readonly ProjectResource[];
}>;

function remains(resource: RecordedResource, unresolved: boolean): boolean {
	return resource.state === "Failed"
		? unresolved ||
				resource.hasProvisionedBaseline === true ||
				resource.specHash !== undefined
		: resource.state !== "Destroyed";
}

export async function projectInventory(
	store: Pick<EventStore, "read">,
	project: string,
	{ tenant, actor, identity }: DeploymentAccessScope,
): Promise<ProjectInventory> {
	const events = await collectStream(store, `deployment:${project}`);
	if (events.length === 0 || events.some((event) => event.tenant !== tenant))
		return { standing: "none", resources: [] };
	if (!mayAccessDeployment(foldDeploymentOwnership(events), actor, identity))
		return { standing: "other-holder", resources: [] };
	const unresolved = hasUnresolvedReconciliation(events);
	const resources = [...recordedResources(events).values()]
		.filter((resource) => remains(resource, unresolved))
		.map(({ resourceId, plan, providerId }) => ({
			name: resourceId,
			...(plan && { kind: plan.port }),
			...(providerId !== undefined && { provider: providerId }),
			holdsData: plan === undefined || requiresRecoveryEvidence(plan),
		}));
	return { standing: "held", resources };
}
