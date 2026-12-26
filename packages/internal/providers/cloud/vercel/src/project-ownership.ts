import {
	claimOwnership,
	type OwnedResource,
	type ResolveRequest,
	resourceOwnerMark,
} from "@hobo/core";
import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
} from "@hobo/core/json";
import { withApprovedId } from "./deployment-ownership.js";

export const VERCEL_PROJECT_OWNER_VARIABLE = "HOBO_OWNER";
export const VERCEL_PROJECT_ENVIRONMENT_PREFIX = "/v10/projects/";

const LABEL = "Vercel project";

// domain-view:
export interface VercelProjectIdentity {
	readonly id: string;
	readonly name: string;
	readonly accountId: string;
}

export function projectOwnerVariables(request: ResolveRequest): JsonObject {
	return request.owner === undefined
		? {}
		: {
				environmentVariables: [
					{
						key: VERCEL_PROJECT_OWNER_VARIABLE,
						value: resourceOwnerMark(request.owner),
						type: "plain",
						target: ["development"],
					},
				],
			};
}

export function projectEnvironmentPath(projectId: string): string {
	return `${VERCEL_PROJECT_ENVIRONMENT_PREFIX}${encodeURIComponent(projectId)}/env`;
}

export function projectOwnerMark(environment: JsonObject): string | undefined {
	const entries = isJsonArray(environment.envs) ? environment.envs : [];
	const marks = new Set(
		entries
			.filter(isJsonObject)
			.filter(({ key }) => key === VERCEL_PROJECT_OWNER_VARIABLE)
			.map(({ value }) => (isJsonString(value) ? value : "")),
	);
	return marks.size === 0 ? undefined : [...marks].sort().join(",");
}

export function claimProjectById(
	request: ResolveRequest,
	project: VercelProjectIdentity,
	approvedId: string | undefined,
): OwnedResource {
	return claimOwnership(withApprovedId(request, approvedId), {
		label: LABEL,
		name: importName(request, project),
		physicalId: project.id,
		evidence: { kind: "recorded-id" },
	});
}

export function claimProjectByMark(
	request: ResolveRequest,
	project: VercelProjectIdentity,
	environment: JsonObject,
): OwnedResource {
	return claimOwnership(withApprovedId(request, undefined), {
		label: LABEL,
		name: importName(request, project),
		physicalId: project.id,
		evidence: {
			kind: "mark",
			field: `${VERCEL_PROJECT_OWNER_VARIABLE} environment variable`,
			value: projectOwnerMark(environment),
		},
	});
}

function importName(
	{ imports }: ResolveRequest,
	{ accountId, id, name }: VercelProjectIdentity,
): string {
	if (imports?.includes(id)) return id;
	return `${accountId}/${name}`;
}
