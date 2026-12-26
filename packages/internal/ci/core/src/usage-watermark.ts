import type { Lease } from "./_generated/ci_pb.js";
import { compareCiUsageInstants } from "./usage-time.js";

export const ACTIVE_STATES = new Set([
	"reserved",
	"dispatching",
	"dispatched",
	"claiming",
	"running",
	"uncertain",
]);

export function shouldCountLocalUsage(
	lease: Lease,
	observedAt: string,
): boolean {
	const order = compareCiUsageInstants(
		lease.usageCompletedAt || lease.settledAt,
		observedAt,
	);
	return order === undefined || order >= 0;
}
