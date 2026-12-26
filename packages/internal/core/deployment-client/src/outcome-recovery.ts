import {
	CLOUD_EVENTS,
	collectStream,
	type ResourceReconciliationClaim,
	type ResourceReconciliationDeps,
	ResourceReconciliationError,
	resolveResourceReconciliation,
} from "@hobo/control-plane";
import type { EventEnvelope } from "@hobo/core";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import type { ProgressEvent, YardRuntime, YardSession } from "./yard-client.js";

export interface UncertainOperation {
	readonly tenant: string;
	readonly deploymentId: string;
	readonly resourceId: string;
	readonly operation: "apply" | "destroy";
	readonly operationGeneration?: string;
	readonly reservationId?: string;
	readonly failureEventId: string;
}

export type ObservedOutcome = Pick<
	ResourceReconciliationClaim,
	"outcome" | "financial" | "evidenceRef"
>;

export interface OutcomeRecovery
	extends Pick<
		ResourceReconciliationDeps,
		"authorize" | "verifyOutcome" | "verifyFinancial"
	> {
	observe(operation: UncertainOperation): Promise<ObservedOutcome | undefined>;
}

function uncertainOperations(
	events: readonly EventEnvelope[],
	deploymentId: string,
	tenant: string,
): UncertainOperation[] {
	const generations = new Map<string, string>();
	const open = new Map<string, UncertainOperation>();
	for (const { id, type, data } of events) {
		if (!isJsonObject(data) || !isJsonString(data.resourceId)) continue;
		const { resourceId } = data;
		if (
			type === CLOUD_EVENTS.ResourceDestroying &&
			isJsonString(data.operationGeneration)
		)
			generations.set(resourceId, data.operationGeneration);
		else if (
			type === CLOUD_EVENTS.ResourceReconciled &&
			isJsonString(data.failureEventId)
		)
			open.delete(data.failureEventId);
		else if (
			type === CLOUD_EVENTS.ResourceFailed &&
			data.requiresReconciliation === true
		) {
			const operation =
				data.reconciliationOperation === "destroy" ? "destroy" : "apply";
			const generation = generations.get(resourceId);
			open.set(id, {
				tenant,
				deploymentId,
				resourceId,
				operation,
				failureEventId: id,
				...(operation === "destroy" &&
					generation !== undefined && { operationGeneration: generation }),
				...(isJsonString(data.reservationId) && {
					reservationId: data.reservationId,
				}),
			});
		}
	}
	return [...open.values()];
}

function claimFor(
	uncertain: UncertainOperation,
	{ outcome, financial, evidenceRef }: ObservedOutcome,
): ResourceReconciliationClaim {
	const { tenant, deploymentId, resourceId, failureEventId } = uncertain;
	const base = {
		tenant,
		deploymentId,
		resourceId,
		failureEventId,
		outcome,
		financial,
		evidenceRef,
	};
	return uncertain.operation === "destroy"
		? {
				...base,
				operation: "destroy",
				operationGeneration: uncertain.operationGeneration ?? "",
			}
		: { ...base, operation: "apply" };
}

export async function recoverUncertainOutcomes(
	runtime: Pick<YardRuntime, "store" | "actorHost" | "outcomeRecovery">,
	deploymentId: string,
	session: YardSession,
	guard?: {
		readonly history: readonly EventEnvelope[];
		readonly current: () => Promise<boolean>;
		readonly confirmed: Set<string>;
	},
): Promise<ProgressEvent[]> {
	const { store, actorHost, outcomeRecovery: recovery } = runtime;
	const uncertain = uncertainOperations(
		guard?.history ??
			(await collectStream(store, `deployment:${deploymentId}`)),
		deploymentId,
		session.tenant,
	);
	const held: ProgressEvent[] = [];
	for (const operation of uncertain) {
		const hold = (detail: string) =>
			held.push({
				type: "resource.OutcomeUnverified",
				resourceId: operation.resourceId,
				detail,
			});
		if (recovery === undefined) {
			hold(
				`The last ${operation.operation} has no verified outcome, and this Yard cannot check it with the provider. Running this command again will not clear it. The Yard's operator must record the verified outcome.`,
			);
			continue;
		}
		if (guard && !(await guard.current())) break;
		try {
			const observed = await recovery.observe(operation);
			if (observed === undefined) {
				hold(
					`The Yard could not tell what the last ${operation.operation} did. Check the resource with its provider, then run this command again.`,
				);
				continue;
			}
			const { eventId } = await resolveResourceReconciliation(
				{
					store,
					actorHost,
					authorize: async (input) =>
						(await recovery.authorize(input)) && (!guard || guard.current()),
					verifyOutcome: (input) => recovery.verifyOutcome(input),
					verifyFinancial: (input) => recovery.verifyFinancial(input),
				},
				{ ...claimFor(operation, observed), actor: session.principal },
			);
			guard?.confirmed.add(eventId);
		} catch (error) {
			hold(
				error instanceof ResourceReconciliationError
					? error.message
					: "The Yard's outcome check failed. Run this command again once the provider can be reached.",
			);
		}
	}
	return held;
}
