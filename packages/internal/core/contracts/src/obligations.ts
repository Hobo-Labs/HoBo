import type { ObligationRecord } from "./gatekeeper.js";

export type ObligationStanding = "satisfied" | "pending" | "overdue";

export function obligationStanding(
	obligation: ObligationRecord,
	nowMs: number,
): ObligationStanding {
	if (obligation.satisfied) return "satisfied";
	if (obligation.deadline === undefined) return "pending";
	return nowMs < Date.parse(obligation.deadline) ? "pending" : "overdue";
}
