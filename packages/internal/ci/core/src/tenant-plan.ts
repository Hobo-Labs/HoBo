import {
	createUsageEvent,
	type MeteringSink,
	type PlanAdmission,
	type PlanAdmissionDecision,
	type PlanAdmissionReference,
	type PlannedUsage,
	parseTenantId,
} from "@hobo/core";
import { z } from "zod";
import type { Lease } from "./_generated/ci_pb.js";
import type { CiPlanSettlement } from "./_generated/cue/ci/types.js";
import { shiftCiUsageInstant } from "./usage-time.js";

export interface MeteredCiPlan {
	readonly admission: PlanAdmission;
	readonly metering: MeteringSink;
	readonly settle?: undefined;
}

export interface SettledCiPlan {
	readonly admission: PlanAdmission;
	readonly metering?: undefined;
	settle(settlement: CiPlanSettlement): Promise<void>;
}

export type CiTenantPlan = MeteredCiPlan | SettledCiPlan;

export const CI_COMPUTE = { eventType: "run.compute", unit: "second" } as const;
export const CI_EGRESS = { eventType: "resource.egress", unit: "gb" } as const;

const BYTES_PER_GB = 1_000_000_000;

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

function gigabytes(bytes: number | undefined): number {
	if (bytes === undefined) return 0;
	if (!Number.isFinite(bytes) || bytes < 0)
		throw new Error("invalid CI egress quantity");
	return bytes / BYTES_PER_GB;
}

function egressCap({ sandboxPricing }: Lease): number {
	return gigabytes(
		sandboxPricing &&
			sandboxPricing.maxEgressBytes + sandboxPricing.networkHeadroomBytes,
	);
}

export function admitCiCompute(
	plan: CiTenantPlan,
	reference: PlanAdmissionReference,
	lease: Lease,
	at: string,
): Promise<PlanAdmissionDecision> {
	const egressGb = egressCap(lease);
	const usage: PlannedUsage[] = [
		{ ...CI_COMPUTE, quantity: seconds(lease.reservedMinutes * 60) },
	];
	if (egressGb > 0) usage.push({ ...CI_EGRESS, quantity: egressGb });
	return plan.admission.admit({
		...reference,
		at,
		usage,
		attribution: { run: lease.id },
	});
}

const AlreadyMetered = z.object({ code: z.literal("usage-conflict") });

export async function settleCiPlan(
	plan: CiTenantPlan,
	settlement: CiPlanSettlement,
): Promise<void> {
	if (plan.settle) return plan.settle(settlement);
	const reference: PlanAdmissionReference = {
		tenantId: parseTenantId(settlement.tenantId),
		admissionKey: settlement.admissionKey,
	};
	const measured = [
		{
			...CI_COMPUTE,
			usageKey: reference.admissionKey,
			quantity: settlement.computeSeconds,
		},
		{
			...CI_EGRESS,
			usageKey: `${reference.admissionKey}:egress`,
			quantity: settlement.egressGb,
		},
	];
	for (const usage of measured) {
		if (usage.quantity === 0) continue;
		try {
			await plan.metering.emit(
				createUsageEvent({
					...reference,
					...usage,
					resource: settlement.resource,
					timestamp: settlement.completedAt,
					attribution: { run: settlement.run },
				}),
			);
		} catch (error) {
			if (!AlreadyMetered.safeParse(error).success) throw error;
		}
	}
	await plan.admission.release(reference);
}

export async function finishCiCompute(
	plan: CiTenantPlan,
	reference: PlanAdmissionReference,
	lease: Lease,
): Promise<void> {
	const computeSeconds = ciComputeSeconds(lease);
	const egressGb = gigabytes(lease.sandboxStoppedUsage?.egressBytes);
	if (computeSeconds === 0 && egressGb === 0) {
		await plan.admission.release(reference);
		return;
	}
	const completedAt = shiftCiUsageInstant(
		lease.usageCompletedAt || lease.settledAt,
		0,
	);
	if (!completedAt || !lease.offerId)
		throw new Error("CI usage needs its offer and completion time");
	await settleCiPlan(plan, {
		...reference,
		run: lease.id,
		resource: lease.offerId,
		completedAt,
		computeSeconds,
		egressGb,
	});
}
