import { canonicalJson } from "@hobo/contracts";
import type { EventEnvelope, EventStore, PrincipalRef } from "@hobo/core";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import { CLOUD_EVENTS } from "../events.js";
import { collectStream } from "../store/index.js";
import { assertDeploymentHistoryScope } from "./history-scope.js";

export const ANONYMOUS_PRINCIPAL: PrincipalRef = Object.freeze({
	kind: "user",
	id: "user:anonymous",
});
export const ERASED_PRINCIPAL_PREFIX = "subject:";

export interface DeploymentOwnership {
	readonly owner?: PrincipalRef;
	readonly holder?: PrincipalRef;
	readonly claimed?: boolean;
	readonly pendingClaimBy?: PrincipalRef;
}

export interface DeploymentAccessScope {
	readonly tenant: string;
	readonly actor: PrincipalRef;
}

type OwnershipEvent = Pick<EventEnvelope, "type" | "data"> & {
	readonly actor?: PrincipalRef;
};

export function accountPrincipal(account: string): PrincipalRef {
	return {
		kind: "user",
		id: account.includes(":") ? account : `user:${account}`,
	};
}

function canonicalPrincipal(principal: PrincipalRef): PrincipalRef {
	return {
		...principal,
		...(principal.kind === "user" && accountPrincipal(principal.id)),
		...(principal.delegatedBy && {
			delegatedBy: canonicalPrincipal(principal.delegatedBy),
		}),
	};
}

export function samePrincipal(
	left: PrincipalRef | undefined,
	right: PrincipalRef,
): boolean {
	return (
		left !== undefined &&
		canonicalJson(canonicalPrincipal(left)) ===
			canonicalJson(canonicalPrincipal(right))
	);
}

function isErased({ id, delegatedBy }: PrincipalRef): boolean {
	return (
		id.startsWith(ERASED_PRINCIPAL_PREFIX) ||
		(delegatedBy !== undefined && isErased(delegatedBy))
	);
}

function activeHolder({
	holder,
}: DeploymentOwnership): PrincipalRef | undefined {
	return holder && isErased(holder) ? undefined : holder;
}

export function advanceDeploymentOwnership(
	ownership: DeploymentOwnership,
	{ type, data, actor }: OwnershipEvent,
): DeploymentOwnership {
	if (!actor) return ownership;
	switch (type) {
		case CLOUD_EVENTS.DeploymentImported:
			return ownership.owner
				? ownership
				: { ...ownership, owner: { kind: actor.kind, id: actor.id } };
		case CLOUD_EVENTS.DeploymentHeld:
		case CLOUD_EVENTS.DeploymentRequested:
			return activeHolder(ownership)
				? ownership
				: {
						holder: actor,
						owner: { kind: actor.kind, id: actor.id },
						claimed: undefined,
						pendingClaimBy: undefined,
					};
		case CLOUD_EVENTS.DeploymentClaimed: {
			const newOwner = isJsonObject(data) ? data.newOwner : undefined;
			const accepted = isJsonObject(data) && data.accepted === true;
			if (
				!isJsonObject(newOwner) ||
				newOwner.kind !== (accepted ? actor.kind : "user") ||
				!isJsonString(newOwner.id)
			)
				return ownership;
			const owner: PrincipalRef = {
				kind: accepted ? actor.kind : "user",
				id: newOwner.id,
			};
			return accepted
				? { owner, holder: actor, claimed: true, pendingClaimBy: undefined }
				: { ...ownership, owner, claimed: true, pendingClaimBy: actor };
		}
		default:
			return ownership;
	}
}

export function foldDeploymentOwnership(
	events: readonly OwnershipEvent[],
): DeploymentOwnership {
	return events.reduce(advanceDeploymentOwnership, {});
}

export function holdsDeployment(
	ownership: DeploymentOwnership,
	actor: PrincipalRef,
): boolean {
	const holder = activeHolder(ownership);
	return holder === undefined || samePrincipal(holder, actor);
}

export function mayAccessDeployment(
	ownership: DeploymentOwnership,
	actor: PrincipalRef,
): boolean {
	return (
		holdsDeployment(ownership, actor) ||
		(samePrincipal(ownership.holder, ANONYMOUS_PRINCIPAL) &&
			ownership.pendingClaimBy === undefined)
	);
}

export async function readAccessibleDeployment(
	store: Pick<EventStore, "read">,
	deploymentId: string,
	{ tenant, actor }: DeploymentAccessScope,
): Promise<EventEnvelope[]> {
	const events = await collectStream(store, `deployment:${deploymentId}`);
	if (events.some((event) => event.tenant !== tenant)) return [];
	assertDeploymentHistoryScope(events, deploymentId, tenant);
	return mayAccessDeployment(foldDeploymentOwnership(events), actor)
		? events
		: [];
}
