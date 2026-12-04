import { clone, toJsonString } from "@bufbuild/protobuf";
import { type Lease, LeaseSchema } from "./_generated/ci_pb.js";
import { ciUsageAtOrBefore } from "./usage-time.js";

/** Only monotonic, session-bound retirement bookkeeping may outlive admission. */
export function isIsolatedRetirementTransition(
	before: Lease,
	after: Lease,
	type: string,
	at: string,
): boolean {
	if (
		before.pipelineId ||
		before.provider !== "hobo-box-worker" ||
		!["dispatching", "dispatched", "claiming", "running", "uncertain"].includes(
			before.state,
		) ||
		before.sandboxName !== `hobo-${before.id}` ||
		!before.sandboxSessionId ||
		!ciUsageAtOrBefore(before.createdAt, at)
	)
		return false;
	const stageChange =
		type === "ci.SandboxStopRequested" &&
		["created", "registering", "starting", "running"].includes(
			before.sandboxStage,
		) &&
		after.sandboxStage === "stopping" &&
		!before.usageCompletedAt &&
		!after.usageCompletedAt;
	const stopped =
		type === "ci.SandboxStopped" &&
		before.sandboxStage === "stopping" &&
		after.sandboxStage === "stopped" &&
		!before.usageCompletedAt &&
		!after.usageCompletedAt;
	const removed =
		type === "ci.SandboxRemoved" &&
		before.sandboxStage === "stopped" &&
		after.sandboxStage === "stopped" &&
		!before.usageCompletedAt &&
		after.usageCompletedAt === at;
	if (!stageChange && !stopped && !removed) return false;
	const normalized = clone(LeaseSchema, after);
	normalized.sandboxStage = before.sandboxStage;
	normalized.usageCompletedAt = before.usageCompletedAt;
	return (
		toJsonString(LeaseSchema, normalized) === toJsonString(LeaseSchema, before)
	);
}

/** Reject a malformed isolated stop before it can be treated as another execution transition. */
export function validateIsolatedRetirementTransition(
	before: Lease,
	after: Lease,
	type: string,
	at: string,
): boolean {
	if (
		before.provider !== "hobo-box-worker" ||
		![
			"ci.SandboxStopRequested",
			"ci.SandboxStopped",
			"ci.SandboxRemoved",
		].includes(type)
	)
		return false;
	if (!isIsolatedRetirementTransition(before, after, type, at)) {
		throw new Error("invalid isolated retirement transition");
	}
	return true;
}
