import type { EventEnvelope } from "@hobo/core";
import { CLOUD_EVENTS } from "../events.js";
import {
	changedSinceLastDeployed,
	desiredSpecHash,
	recordedResources,
} from "../orchestrator/desired-state.js";
import type {
	DeploymentViewRow,
	ResourceLifecycle,
} from "../projections/deployment-view.js";
import { computeDrift } from "../projections/drift-view.js";

export type DeploymentCondition =
	| "as-planned"
	| "changing"
	| "stalled"
	| "needs-attention"
	| "ended"
	| "unknown";

export const STALLED_AFTER_MS = 3_600_000;

const TROUBLED: ReadonlySet<ResourceLifecycle> = new Set([
	"failed",
	"reconciliation-required",
]);

type Recorded = Exclude<DeploymentCondition, "stalled">;

function redeployedUnchanged(
	row: DeploymentViewRow,
	events: readonly EventEnvelope[],
): boolean {
	if (
		!events.some(({ type }) => type === CLOUD_EVENTS.DeploymentDeployed) ||
		changedSinceLastDeployed(events)
	)
		return false;
	const recorded = recordedResources(events);
	return (row.plan?.resources ?? []).every((resource) => {
		const { state, specHash } = recorded.get(resource.name) ?? {};
		return state === "Provisioned" && specHash === desiredSpecHash(resource);
	});
}

function againstPlan(row: DeploymentViewRow): Recorded {
	switch (computeDrift(row).status) {
		case "in-sync":
			return "as-planned";
		case "converging":
			return "changing";
		case "out-of-sync":
			return "needs-attention";
		case "unknown":
			return "unknown";
	}
}

export function recordedCondition(
	row: DeploymentViewRow,
	events: readonly EventEnvelope[],
	release: boolean,
): Recorded {
	const states = Object.values(row.resources);
	switch (row.status) {
		case "needs-human":
		case "rejected":
			return "needs-attention";
		case "rolled-back":
			return "ended";
	}
	if (states.some((state) => TROUBLED.has(state))) return "needs-attention";
	if (
		row.plan === undefined &&
		states.length > 0 &&
		states.every((state) => state === "destroyed")
	)
		return "ended";
	if (
		states.includes("destroying") ||
		(release && states.includes("destroyed"))
	)
		return "changing";
	return row.status === "deployed" ||
		(row.status === "planned" && redeployedUnchanged(row, events))
		? againstPlan(row)
		: "changing";
}

export function conditionAt(
	recorded: Recorded,
	lastEventAt: string,
	nowMs: number,
): DeploymentCondition {
	return recorded === "changing" &&
		!(nowMs - Date.parse(lastEventAt) < STALLED_AFTER_MS)
		? "stalled"
		: recorded;
}
