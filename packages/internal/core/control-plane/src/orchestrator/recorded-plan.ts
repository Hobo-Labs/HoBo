import type { EventEnvelope, JsonValue } from "@hobo/core";
import { isJsonObject } from "@hobo/core/json";
import { compareCodeUnits } from "@hobo/core/order";
import {
	DeploymentPlanError,
	parseDeploymentPlan,
	ResourcePlanError,
} from "@hobo/manifest-plan";
import { CLOUD_EVENTS } from "../events.js";
import { DEPLOYMENT_PLAN_SCHEMA, type DeploymentPlan } from "../plan-types.js";
import {
	deploymentPlanHash,
	foldDeploymentTransition,
} from "./deployment-transition.js";
import { desiredSpecHash, recordedResources } from "./desired-state.js";

function isPlan(
	value: JsonValue | undefined,
): value is JsonValue & DeploymentPlan {
	try {
		parseDeploymentPlan(value);
		return true;
	} catch (error) {
		if (
			error instanceof DeploymentPlanError ||
			error instanceof ResourcePlanError
		)
			return false;
		throw error;
	}
}

function admittedPlans(events: readonly EventEnvelope[]) {
	return events.flatMap(({ type, data }) =>
		type === CLOUD_EVENTS.DeploymentPlanned &&
		isJsonObject(data) &&
		isPlan(data.plan)
			? [data.plan]
			: [],
	);
}

function planOfRecorded(
	events: readonly EventEnvelope[],
): DeploymentPlan | undefined {
	const admitted = admittedPlans(events)
		.flatMap((plan) => plan.resources)
		.reverse();
	const remaining = [...recordedResources(events).values()].filter(
		({ state }) => state !== "Destroyed",
	);
	const resources = remaining
		.flatMap(({ resourceId, plan, specHash }) => {
			const candidates = admitted.filter(({ name }) => name === resourceId);
			return (
				plan ??
				candidates.find((entry) => desiredSpecHash(entry) === specHash) ??
				candidates[0] ??
				[]
			);
		})
		.sort((a, b) => compareCodeUnits(a.name, b.name));
	if (resources.length < remaining.length) return undefined;
	return {
		schema: DEPLOYMENT_PLAN_SCHEMA,
		resources,
		dependencyOrder: resources.map(({ name }) => name),
		objective: "min-cost",
	};
}

export function recordedTeardownPlan(
	events: readonly EventEnvelope[],
): DeploymentPlan | undefined {
	const state = foldDeploymentTransition(events);
	if (state.status !== "active") return planOfRecorded(events);
	const { kind, planHash } = state.transition;
	if (kind !== "rollback") return undefined;
	const started = events
		.map(({ type }) => type)
		.lastIndexOf(CLOUD_EVENTS.DeploymentTransitionStarted);
	return [
		planOfRecorded(events.slice(0, started)),
		...admittedPlans(events),
	].find((plan) => plan && deploymentPlanHash(plan) === planHash);
}
