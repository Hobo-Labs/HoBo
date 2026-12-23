import type { UsageAttribution, UsageEventType } from "./metering.js";
import type { TenantId } from "./tenant.js";

export interface PlannedUsage {
	readonly eventType: UsageEventType;
	readonly unit: string;
	readonly quantity: number;
}

export interface PlanAdmissionReference {
	readonly tenantId: TenantId;
	readonly admissionKey: string;
}

export interface PlanAdmissionRequest extends PlanAdmissionReference {
	readonly at: string;
	readonly usage: readonly PlannedUsage[];
	readonly attribution?: UsageAttribution;
}

export type PlanDenialCode =
	| "plan.missing"
	| "plan.not-included"
	| "plan.limit-exceeded";

export type PlanAdmissionDecision =
	| {
			readonly verdict: "allow";
			readonly planId: string;
			readonly planRevision: number;
			readonly admission: "created" | "existing";
	  }
	| {
			readonly verdict: "deny";
			readonly code: PlanDenialCode;
			readonly reason: string;
	  };

export interface PlanAdmission {
	admit(request: PlanAdmissionRequest): Promise<PlanAdmissionDecision>;
	release(reference: PlanAdmissionReference): Promise<boolean>;
}
