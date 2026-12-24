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
export const MACHINE_ACCOUNT_PREFIX = "machine-account:";

export interface AccountIdentity {
	readonly issuer: string;
	readonly tenant: string;
}

export interface DeploymentOwnership {
	readonly owner?: PrincipalRef;
	readonly holder?: PrincipalRef;
	readonly holderIdentity?: AccountIdentity;
	readonly claimed?: boolean;
	readonly pendingClaimBy?: PrincipalRef;
	readonly pendingClaimIdentity?: AccountIdentity;
}

export interface DeploymentAccessScope {
	readonly tenant: string;
	readonly actor: PrincipalRef;
	readonly identity?: AccountIdentity;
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

const UNUSABLE_IDENTITY: AccountIdentity = Object.freeze({
	issuer: "",
	tenant: "",
});

export function isMachineAccount({ id, delegatedBy }: PrincipalRef): boolean {
	return (
		id.startsWith(MACHINE_ACCOUNT_PREFIX) ||
		(delegatedBy !== undefined && isMachineAccount(delegatedBy))
	);
}

export function usableIdentity(
	actor: PrincipalRef,
	identity: AccountIdentity | undefined,
): boolean {
	return (
		identity === undefined ||
		(Boolean(identity.issuer && identity.tenant) && !isMachineAccount(actor))
	);
}

export function matchesIdentity(
	recorded: AccountIdentity | undefined,
	actor: PrincipalRef,
	identity: AccountIdentity | undefined,
): boolean {
	return (
		usableIdentity(actor, identity) &&
		(recorded === undefined ||
			(recorded.issuer === identity?.issuer &&
				recorded.tenant === identity.tenant))
	);
}

function recordedIdentity(
	data: OwnershipEvent["data"],
): AccountIdentity | undefined {
	const identity = isJsonObject(data) ? data.identity : undefined;
	if (identity === undefined) return undefined;
	return isJsonObject(identity) &&
		isJsonString(identity.issuer) &&
		isJsonString(identity.tenant)
		? { issuer: identity.issuer, tenant: identity.tenant }
		: UNUSABLE_IDENTITY;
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
			if (
				samePrincipal(activeHolder(ownership), actor) &&
				ownership.holderIdentity === undefined
			)
				return { ...ownership, holderIdentity: recordedIdentity(data) };
			return activeHolder(ownership)
				? ownership
				: {
						holder: actor,
						holderIdentity: recordedIdentity(data),
						owner: { kind: actor.kind, id: actor.id },
						claimed: undefined,
						pendingClaimBy: undefined,
						pendingClaimIdentity: undefined,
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
			const identity = recordedIdentity(data);
			return accepted
				? {
						owner,
						holder: actor,
						holderIdentity: identity,
						claimed: true,
						pendingClaimBy: undefined,
						pendingClaimIdentity: undefined,
					}
				: {
						...ownership,
						owner,
						claimed: true,
						pendingClaimBy: actor,
						pendingClaimIdentity: identity,
					};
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
	identity?: AccountIdentity,
): boolean {
	const holder = activeHolder(ownership);
	return (
		usableIdentity(actor, identity) &&
		(holder === undefined ||
			(samePrincipal(holder, actor) &&
				matchesIdentity(ownership.holderIdentity, actor, identity)))
	);
}

export function madePendingClaim(
	{ pendingClaimBy, pendingClaimIdentity }: DeploymentOwnership,
	actor: PrincipalRef,
	identity?: AccountIdentity,
): boolean {
	return (
		samePrincipal(pendingClaimBy, actor) &&
		matchesIdentity(pendingClaimIdentity, actor, identity)
	);
}

export function mayAccessDeployment(
	ownership: DeploymentOwnership,
	actor: PrincipalRef,
	identity?: AccountIdentity,
): boolean {
	return (
		holdsDeployment(ownership, actor, identity) ||
		(samePrincipal(ownership.holder, ANONYMOUS_PRINCIPAL) &&
			(ownership.pendingClaimBy === undefined ||
				madePendingClaim(ownership, actor, identity)))
	);
}

export class UnauthorizedCommandError extends Error {
	readonly code = "gateway.unauthorized";
	constructor(reason: string) {
		super(reason);
		this.name = "UnauthorizedCommandError";
	}
}

export function assertDeploymentOwner(
	ownership: DeploymentOwnership,
	{ actor, identity }: Omit<DeploymentAccessScope, "tenant">,
	allowed = holdsDeployment,
): void {
	if (!allowed(ownership, actor, identity))
		throw new UnauthorizedCommandError(
			"deployment belongs to a different principal",
		);
}

export async function readAccessibleDeployment(
	store: Pick<EventStore, "read">,
	deploymentId: string,
	{ tenant, actor, identity }: DeploymentAccessScope,
): Promise<EventEnvelope[]> {
	const events = await collectStream(store, `deployment:${deploymentId}`);
	if (events.some((event) => event.tenant !== tenant)) return [];
	assertDeploymentHistoryScope(events, deploymentId, tenant);
	return mayAccessDeployment(foldDeploymentOwnership(events), actor, identity)
		? events
		: [];
}
