import type {
	EventEnvelope,
	EventInput,
	EventStore,
	PrincipalRef,
} from "@hobo/core";
import { emit } from "@hobo/core";
import { deploymentClaimed, deploymentHeld } from "../events.js";
import { assertDeploymentHistoryScope } from "../orchestrator/history-scope.js";
import {
	ANONYMOUS_PRINCIPAL,
	accountPrincipal,
	type DeploymentAccessScope,
	type DeploymentOwnership,
	ERASED_PRINCIPAL_PREFIX,
	foldDeploymentOwnership,
	holdsDeployment,
	mayAccessDeployment,
	samePrincipal,
} from "../orchestrator/ownership.js";
import { collectStream, currentFenceToken } from "../store/index.js";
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
): boolean {
	const { owner, holder, pendingClaimBy } = ownership;
	if (pendingClaimBy === undefined)
		return mayAccessDeployment(ownership, actor);
	if (samePrincipal(ANONYMOUS_PRINCIPAL, actor)) return false;
	return (
		(actor.kind !== "user" && owner?.id === actor.id) ||
		[owner, holder, pendingClaimBy].some((principal) =>
			samePrincipal(principal, actor),
		)
	);
}

async function record(
	store: EventStore,
	history: readonly EventEnvelope[],
	event: EventInput,
	stream: string,
	{ tenant, actor }: DeploymentAccessScope,
): Promise<void> {
	const fenceToken = currentFenceToken(store, stream);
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
	{ tenant, actor }: DeploymentAccessScope,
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
	if (samePrincipal(ownership.holder, actor)) return "held";
	if (!holdsDeployment(ownership, actor)) return "denied";
	await record(store, events, deploymentHeld({ deploymentId }), stream, {
		tenant,
		actor,
	});
	return "held";
}

export async function claimDeployment(
	store: EventStore,
	{ deploymentId, account }: { deploymentId: string; account: string },
	{ tenant, actor }: DeploymentAccessScope,
): Promise<DeploymentClaimResult> {
	const newOwner: PrincipalRef =
		actor.kind !== "user" && actor.id === account
			? { kind: actor.kind, id: actor.id }
			: accountPrincipal(account);
	if (
		!/^\S+$/u.test(account) ||
		account.startsWith(ERASED_PRINCIPAL_PREFIX) ||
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
		!(
			mayClaimDeployment(ownership, actor) ||
			(repeated && mayAccessDeployment(ownership, actor))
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
