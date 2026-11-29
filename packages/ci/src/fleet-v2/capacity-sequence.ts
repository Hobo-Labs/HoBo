import { AssignmentRejectionCode } from "../_generated/fleet_v2_pb.js";
import { rejectFleet } from "./state-machine.js";

export function nextCapacitySequence(sequence: number): number {
	if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= 0xffffffff)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_CONFLICT,
			"capacity sequence exhausted; no further changes can be recorded",
		);
	return sequence + 1;
}
