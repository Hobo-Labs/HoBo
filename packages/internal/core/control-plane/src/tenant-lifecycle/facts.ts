import type { DurableEventStore, EventInput, PrincipalRef } from "@hobo/core";
import { isOptimisticConflict } from "@hobo/core/eventstore";
import type {
	SubjectErased,
	TenantClosed,
	TenantErased,
	TenantExported,
} from "../_generated/cue/lifecycle/types.js";

export const TENANT_LIFECYCLE_EVENTS = Object.freeze({
	TenantClosed: "tenant.Closed",
	TenantExported: "tenant.Exported",
	TenantErased: "tenant.Erased",
	SubjectErased: "subject.Erased",
	EventErased: "tenant.EventErased",
});

export interface TenantLifecycleOperator {
	readonly tenant: string;
	readonly actor: PrincipalRef;
}

export const TENANT_LIFECYCLE_STREAMS = "tenant-lifecycle:";

export function tenantLifecycleStream(tenant: string): string {
	return `${TENANT_LIFECYCLE_STREAMS}${tenant}`;
}

export function tenantClosed(data: TenantClosed): EventInput {
	return {
		type: TENANT_LIFECYCLE_EVENTS.TenantClosed,
		data,
		meta: { idempotencyKey: "closed" },
	};
}

export function tenantExported(data: TenantExported): EventInput {
	return {
		type: TENANT_LIFECYCLE_EVENTS.TenantExported,
		data,
		meta: { idempotencyKey: `exported:${data.digest}` },
	};
}

export function tenantErased(data: TenantErased): EventInput {
	return {
		type: TENANT_LIFECYCLE_EVENTS.TenantErased,
		data,
		meta: { idempotencyKey: `erased:${data.unsealedEvents}` },
	};
}

export function subjectErased(data: SubjectErased): EventInput {
	return {
		type: TENANT_LIFECYCLE_EVENTS.SubjectErased,
		data,
		meta: {
			idempotencyKey: `subject-erased:${data.statement}:${data.residualEvents ?? "unknown"}`,
		},
	};
}

const RECORD_ATTEMPTS = 8;

export async function recordFact(
	journal: Pick<DurableEventStore, "read">,
	store: Pick<DurableEventStore, "append">,
	operator: TenantLifecycleOperator,
	tenant: string,
	fact: EventInput,
): Promise<boolean> {
	const stream = tenantLifecycleStream(tenant);
	for (let attempt = 1; ; attempt += 1) {
		let expectedSeq = 0;
		for await (const event of journal.read(stream)) expectedSeq = event.seq;
		try {
			const result = await store.append(stream, [fact], {
				expectedSeq,
				tenant: operator.tenant,
				actor: operator.actor,
			});
			return result.appended.length > 0;
		} catch (error) {
			if (
				attempt === RECORD_ATTEMPTS ||
				!(error instanceof Error) ||
				!isOptimisticConflict(error)
			)
				throw error;
		}
	}
}
