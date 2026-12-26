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

const IN_FLIGHT: ReadonlySet<ResourceLifecycle> = new Set([
	"provisioning",
	"destroying",
]);

type Recorded = Exclude<DeploymentCondition, "stalled">;

function redeployedUnchanged(
	row: DeploymentViewRow,
	events: readonly EventEnvelope[],
): boolean {
	if (
		!events.some(({ type }) => type === CLOUD_EVENTS.DeploymentDeployed) ||
		changedSinceLastDeployed(events) ||
		computeDrift(row).status !== "in-sync"
	)
		return false;
	const recorded = recordedResources(events);
	return (row.plan?.resources ?? []).every((resource) => {
		const { state, specHash } = recorded.get(resource.name) ?? {};
		return state === "Provisioned" && specHash === desiredSpecHash(resource);
	});
}

function deployedWithoutPlan({
	resources,
	imported,
}: DeploymentViewRow): Recorded {
	const states = Object.values(resources);
	if (states.some((state) => TROUBLED.has(state))) return "needs-attention";
	if (states.some((state) => IN_FLIGHT.has(state))) return "changing";
	return imported !== true &&
		states.length > 0 &&
		states.every((state) => state === "provisioned")
		? "as-planned"
		: "unknown";
}

export function recordedCondition(
	row: DeploymentViewRow,
	events: readonly EventEnvelope[],
): Recorded {
	const states = Object.values(row.resources);
	switch (row.status) {
		case "needs-human":
		case "rejected":
			return "needs-attention";
		case "rolled-back":
			return "ended";
	}
	if (
		row.plan === undefined &&
		states.length > 0 &&
		states.every((state) => state === "destroyed")
	)
		return "ended";
	if (row.status !== "deployed") {
		if (states.some((state) => TROUBLED.has(state))) return "needs-attention";
		return row.status === "planned" && redeployedUnchanged(row, events)
			? "as-planned"
			: "changing";
	}
	if (row.plan === undefined) return deployedWithoutPlan(row);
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
