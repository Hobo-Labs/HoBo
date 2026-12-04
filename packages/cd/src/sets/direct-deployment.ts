import {
	CLOUD_EVENTS,
	type DeploymentPlan,
	type MatchSelection,
} from "@hobo/cloud";
import type { EventEnvelope } from "@hobo/core";
import { isJsonObject, member, textMember } from "./json.js";

export type DirectDeployment = Readonly<{
	streamId: string;
	deploymentId: string;
	tenant: string;
	/** `config.campId` when the deployment recorded one, else the deployment id. */
	campId: string;
	environment: string;
	plan: DeploymentPlan;
	planSeq: number;
	plannedAt: string;
	matches: readonly MatchSelection[];
	state: "planned" | "deployed" | "rolled-back";
	deployedAtSeq?: number;
}>;

function isPlan<T>(value: T): value is T & DeploymentPlan {
	return (
		isJsonObject(value) &&
		Array.isArray(member(value, "resources")) &&
		Array.isArray(member(value, "dependencyOrder")) &&
		textMember(value, "schema") !== undefined
	);
}

/** Pure fold of one direct deployment stream. A plan is required for a Set. */
export function foldDirectDeployment(
	events: readonly EventEnvelope[],
): DirectDeployment | undefined {
	let deploymentId: string | undefined;
	let tenant: string | undefined;
	let campId: string | undefined;
	let environment = "default";
	type Planned = Pick<
		DirectDeployment,
		"plan" | "planSeq" | "plannedAt" | "matches"
	>;
	let planned: Planned | undefined;
	let deployed: Planned | undefined;
	let state: DirectDeployment["state"] = "planned";
	let deployedAtSeq: number | undefined;
	const pendingMatches = new Map<string, MatchSelection>();
	let streamId = "";
	for (const event of events) {
		streamId = event.streamId;
		deploymentId ??= textMember(event.data, "deploymentId");
		switch (event.type) {
			case CLOUD_EVENTS.DeploymentRequested: {
				tenant = textMember(event.data, "tenant") ?? event.tenant;
				const config = member(event.data, "config");
				campId = textMember(config, "campId") ?? campId;
				environment = textMember(config, "environment") ?? environment;
				break;
			}
			case CLOUD_EVENTS.MatchDecided: {
				const resource = textMember(event.data, "resource");
				const providerId = textMember(event.data, "providerId");
				if (resource !== undefined && providerId !== undefined) {
					pendingMatches.set(resource, {
						resource,
						providerId,
						port: textMember(event.data, "port") ?? "",
						rationale: textMember(event.data, "rationale") ?? "",
					});
				}
				break;
			}
			case CLOUD_EVENTS.DeploymentPlanned: {
				const candidate = member(event.data, "plan");
				if (isPlan(candidate)) {
					const matches = candidate.resources.flatMap((resource) => {
						const match = pendingMatches.get(resource.name);
						return match === undefined ? [] : [match];
					});
					planned = {
						plan: candidate,
						planSeq: event.seq,
						plannedAt: event.ts,
						matches: Object.freeze(matches),
					};
				}
				pendingMatches.clear();
				break;
			}
			case CLOUD_EVENTS.DeploymentDeployed:
				if (planned !== undefined) {
					state = "deployed";
					deployedAtSeq = event.seq;
					deployed = planned;
				}
				break;
			case CLOUD_EVENTS.DeploymentRolledBack:
				state = "rolled-back";
				deployedAtSeq = undefined;
				deployed = undefined;
				break;
			default:
				break;
		}
	}
	const snapshot = deployed ?? planned;
	if (snapshot === undefined || deploymentId === undefined) return undefined;
	const folded = {
		streamId,
		deploymentId,
		tenant: tenant ?? events[0]?.tenant ?? "",
		campId: campId ?? deploymentId,
		environment,
		...snapshot,
		state,
	};
	const result: DirectDeployment =
		deployedAtSeq === undefined ? folded : { ...folded, deployedAtSeq };
	return Object.freeze(result);
}
