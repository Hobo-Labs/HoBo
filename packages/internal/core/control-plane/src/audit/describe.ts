import type { EventEnvelope, JsonObject, PrincipalRef } from "@hobo/core";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import type {
	AuditActor,
	AuditEvent,
	AuditResource,
} from "../_generated/cue/audit/types.js";
import { checkRole } from "../_generated/cue/organizations/parse.js";
import { auditPrincipal, auditProject, auditText } from "./text.js";

function originOf({ delegatedBy }: PrincipalRef): PrincipalRef | undefined {
	return delegatedBy === undefined
		? undefined
		: (originOf(delegatedBy) ?? delegatedBy);
}

const objectOf = (data: EventEnvelope["data"]): JsonObject =>
	isJsonObject(data) ? data : {};

const FIELDS = [
	["principal", "member", auditPrincipal],
	["project", "project", auditProject],
	["workspace", "workspace", auditText],
	["resourceId", "resource", auditText],
	["resource", "resource", auditText],
] as const;

const ORGANIZATION_FIELDS = [
	...FIELDS,
	["providerId", "resource", auditText],
] as const;

const PROJECT_FIELDS = [
	...FIELDS,
	["name", "resource", auditText],
	["valueRef", "resource", auditText],
	["connectionId", "resource", auditText],
	["identityId", "resource", auditText],
	["sessionId", "resource", auditText],
	["execId", "resource", auditText],
] as const;

export type AuditScope =
	| Readonly<{ kind: "organization"; id: string }>
	| Readonly<{ kind: "project"; id: string }>;

export function createDescriber(
	scope: AuditScope,
	erased: (principal: string) => boolean,
) {
	const granted = new Map<string, string>();
	const personOf = (id: string) =>
		erased(id) ? "[erased]" : auditPrincipal(id);
	const actorOf = ({ kind, id }: PrincipalRef): AuditActor => ({
		kind,
		id: kind === "user" ? personOf(id) : auditPrincipal(id),
	});

	function resourceOf(type: string, data: JsonObject): AuditResource {
		const { grantId, scope: reach, newOwner, evidence } = data;
		if (type.startsWith("token.") && isJsonString(grantId)) {
			if (isJsonObject(reach) && isJsonString(reach.resource))
				granted.set(grantId, reach.resource);
			const resource = granted.get(grantId);
			if (resource !== undefined)
				return { kind: "resource", id: auditText(resource) };
		}
		if (isJsonObject(newOwner) && isJsonString(newOwner.id))
			return { kind: "member", id: personOf(newOwner.id) };
		const fields = new Map(
			Object.entries(isJsonObject(evidence) ? evidence : data),
		);
		for (const [field, kind, shown] of scope.kind === "project"
			? PROJECT_FIELDS
			: ORGANIZATION_FIELDS) {
			const id = fields.get(field);
			if (isJsonString(id))
				return { kind, id: kind === "member" ? personOf(id) : shown(id) };
		}
		return { ...scope };
	}

	return (event: EventEnvelope): AuditEvent => {
		const data = objectOf(event.data);
		const origin = originOf(event.actor);
		const { invitation } = data;
		const role = checkRole(
			isJsonObject(invitation) ? invitation.role : data.role,
		);
		return {
			id: event.id,
			at: new Date(event.ts).toISOString(),
			action: event.type,
			actor: actorOf(event.actor),
			...(origin && { onBehalfOf: actorOf(origin) }),
			resource: resourceOf(event.type, data),
			...(scope.kind === "project" && { project: scope.id }),
			...(role.ok && { role: role.value }),
		};
	};
}
