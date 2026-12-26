import type {
	EventEnvelope,
	EventInput,
	EventStore,
	PrincipalRef,
} from "@hobo/core";
import { emit } from "@hobo/core";
import { CLOUD_EVENTS, deploymentClaimed, deploymentHeld } from "../events.js";
import { assertDeploymentHistoryScope } from "../orchestrator/history-scope.js";
import {
	type AccountIdentity,
	ANONYMOUS_PRINCIPAL,
	accountPrincipal,
	type DeploymentAccessScope,
	type DeploymentOwnership,
	ERASED_PRINCIPAL_PREFIX,
	foldDeploymentOwnership,
	holdsDeployment,
	isMachineAccount,
	madePendingClaim,
	matchesIdentity,
	mayAccessDeployment,
	samePrincipal,
	usableIdentity,
} from "../orchestrator/ownership.js";
import { collectStream, loadFenceToken } from "../store/index.js";
import { authorize } from "./gateway.js";

export type DeploymentClaimResult =
	| {
			readonly status: "invalid-account" | "no-deployment" | "denied";
	  }
	| {
			readonly status:
				| "claimed"
				| "accepted"
				| "awaiting-acceptance"
				| "already-owned";
			readonly previousOwner: PrincipalRef;
			readonly newOwner: PrincipalRef;
			readonly correctable: boolean;
	  };

export type DeploymentClaimStatus = DeploymentClaimResult["status"];

export function mayClaimDeployment(
	ownership: DeploymentOwnership,
	actor: PrincipalRef,
	identity?: AccountIdentity,
): boolean {
	const {
		owner,
		holder,
		holderIdentity,
		pendingClaimBy,
		pendingClaimIdentity,
	} = ownership;
	if (pendingClaimBy === undefined)
		return mayAccessDeployment(ownership, actor, identity);
	if (samePrincipal(ANONYMOUS_PRINCIPAL, actor)) return false;
	const offered =
		samePrincipal(owner, actor) ||
		(actor.kind !== "user" && owner?.id === actor.id);
	return (
		(offered && matchesIdentity(pendingClaimIdentity, actor, identity)) ||
		(samePrincipal(holder, actor) &&
			matchesIdentity(holderIdentity, actor, identity)) ||
		madePendingClaim(ownership, actor, identity)
	);
}

async function record(
	store: EventStore,
	history: readonly EventEnvelope[],
	event: EventInput,
	stream: string,
	{ tenant, actor }: DeploymentAccessScope,
): Promise<void> {
	const fenceToken = await loadFenceToken(store, stream);
	await emit(store, stream, [event], {
		expectedSeq: history.at(-1)?.seq ?? 0,
		actor,
		tenant,
		...(fenceToken !== undefined && { fenceToken }),
	});
}

export async function holdDeployment(
	store: EventStore,
	deploymentId: string,
	{ tenant, actor, identity }: DeploymentAccessScope,
): Promise<"held" | "denied"> {
	const stream = `deployment:${deploymentId}`;
	const events = await collectStream(store, stream);
	if (
		!authorize(actor).allowed ||
		events.some((event) => event.tenant !== tenant)
	)
		return "denied";
	assertDeploymentHistoryScope(events, deploymentId, tenant);
	const ownership = foldDeploymentOwnership(events);
	if (!holdsDeployment(ownership, actor, identity)) return "denied";
	const types = events.map(({ type }) => type);
	const ended = types.lastIndexOf(CLOUD_EVENTS.DeploymentRolledBack);
	if (
		samePrincipal(ownership.holder, actor) &&
		(identity === undefined || ownership.holderIdentity !== undefined) &&
		types.lastIndexOf(CLOUD_EVENTS.DeploymentHeld) > ended
	)
		return "held";
	await record(
		store,
		events,
		deploymentHeld({ deploymentId, ...(identity && { identity }) }),
		stream,
		{ tenant, actor },
	);
	return "held";
}

export async function claimDeployment(
	store: EventStore,
	{ deploymentId, account }: { deploymentId: string; account: string },
	{ tenant, actor, identity }: DeploymentAccessScope,
): Promise<DeploymentClaimResult> {
	const newOwner: PrincipalRef =
		actor.kind !== "user" && actor.id === account
			? { kind: actor.kind, id: actor.id }
			: accountPrincipal(account);
	if (
		!/^\S+$/u.test(account) ||
		account.startsWith(ERASED_PRINCIPAL_PREFIX) ||
		isMachineAccount(newOwner) ||
		samePrincipal(newOwner, ANONYMOUS_PRINCIPAL)
	)
		return { status: "invalid-account" };
	const stream = `deployment:${deploymentId}`;
	const events = await collectStream(store, stream);
	const ownership = foldDeploymentOwnership(events);
	const { owner: previousOwner } = ownership;
	if (
		previousOwner === undefined ||
		events.some((event) => event.tenant !== tenant)
	)
		return { status: "no-deployment" };
	assertDeploymentHistoryScope(events, deploymentId, tenant);
	const accepted = samePrincipal(newOwner, actor);
	const correctable = !accepted && !samePrincipal(ANONYMOUS_PRINCIPAL, actor);
	const pending = ownership.pendingClaimBy !== undefined;
	const named =
		ownership.claimed === true && samePrincipal(previousOwner, newOwner);
	const repeated = named && !(pending && accepted);
	if (
		!authorize(actor).allowed ||
		isMachineAccount(actor) ||
		!usableIdentity(actor, identity) ||
		!(
			mayClaimDeployment(ownership, actor, identity) ||
			(repeated && mayAccessDeployment(ownership, actor, identity))
		)
	)
		return { status: "denied" };
	if (repeated)
		return {
			status: pending ? "awaiting-acceptance" : "already-owned",
			previousOwner,
			newOwner,
			correctable: correctable && pending,
		};

	await record(
		store,
		events,
		deploymentClaimed({
			deploymentId,
			newOwner,
			...(accepted && { accepted }),
			...(identity && { identity }),
		}),
		stream,
		{ tenant, actor },
	);
	return {
		status: accepted ? "accepted" : "claimed",
		previousOwner,
		newOwner,
		correctable,
	};
}

export async function claimMachineDeployment(
	store: EventStore,
	{ deploymentId, machine }: { deploymentId: string; machine: PrincipalRef },
	{ actor, identity }: { actor: PrincipalRef; identity: AccountIdentity },
): Promise<DeploymentClaimResult> {
	const stream = `deployment:${deploymentId}`;
	const events = await collectStream(store, stream);
	const ownership = foldDeploymentOwnership(events);
	const { holder, holderIdentity, owner: previousOwner } = ownership;
	const tenant = events[0]?.tenant;
	if (previousOwner === undefined || tenant === undefined)
		return { status: "no-deployment" };
	assertDeploymentHistoryScope(events, deploymentId, tenant);
	if (
		!authorize(actor).allowed ||
		actor.kind !== "user" ||
		actor.delegatedBy !== undefined ||
		actor.id.startsWith(ERASED_PRINCIPAL_PREFIX) ||
		samePrincipal(ANONYMOUS_PRINCIPAL, actor) ||
		!usableIdentity(actor, identity)
	)
		return { status: "denied" };
	const claim = { previousOwner, newOwner: actor, correctable: false };
	if (
		holderIdentity !== undefined &&
		holdsDeployment(ownership, actor, identity)
	)
		return { status: "already-owned", ...claim };
	if (!isMachineAccount(machine) || !samePrincipal(holder, machine))
		return { status: "denied" };
	await record(
		store,
		events,
		deploymentClaimed({
			deploymentId,
			newOwner: actor,
			accepted: true,
			identity,
		}),
		stream,
		{ tenant, actor },
	);
	return { status: "accepted", ...claim };
}
