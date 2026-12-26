import {
	createUsageEvent,
	type MeteringSink,
	type PlanAdmission,
	type PlanAdmissionDecision,
	type PlanAdmissionReference,
} from "@hobo/core";
import type { Lease } from "./_generated/ci_pb.js";
import { shiftCiUsageInstant } from "./usage-time.js";

export interface CiTenantPlan {
	readonly admission: PlanAdmission;
	readonly metering: MeteringSink;
}

const CI_COMPUTE = { eventType: "run.compute", unit: "second" } as const;

function seconds(value: number): number {
	if (!Number.isFinite(value) || value < 0)
		throw new Error("invalid CI compute quantity");
	return value;
}

export function ciComputeSeconds(lease: Lease): number {
	const sandbox = lease.sandboxStoppedUsage;
	return seconds(
		sandbox ? Math.ceil(sandbox.durationMs / 1000) : lease.billedMinutes * 60,
	);
}

export function admitCiCompute(
	plan: CiTenantPlan,
	reference: PlanAdmissionReference,
	lease: Lease,
	at: string,
): Promise<PlanAdmissionDecision> {
	return plan.admission.admit({
		...reference,
		at,
		usage: [{ ...CI_COMPUTE, quantity: seconds(lease.reservedMinutes * 60) }],
		attribution: { run: lease.id },
	});
}

export async function finishCiCompute(
	plan: CiTenantPlan,
	reference: PlanAdmissionReference,
	lease: Lease,
): Promise<void> {
	const quantity = ciComputeSeconds(lease);
	if (quantity > 0) {
		const timestamp = shiftCiUsageInstant(
			lease.usageCompletedAt || lease.settledAt,
			0,
		);
		if (!timestamp || !lease.offerId)
			throw new Error("CI usage needs its offer and completion time");
		await plan.metering.emit(
			createUsageEvent({
				...CI_COMPUTE,
				...reference,
				usageKey: reference.admissionKey,
				resource: lease.offerId,
				quantity,
				timestamp,
				attribution: { run: lease.id },
			}),
		);
	}
	await plan.admission.release(reference);
}
