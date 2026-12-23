import {
	type ControlEvidenceRef,
	evaluateControlCoverage,
	NIST_800_53_SEED_PACK,
	type POLICY_DECIDED_EVENT_TYPE,
} from "../src/index.js";

export const policyDecided: ControlEvidenceRef = {
	kind: "event-stream",
	ref: "event-stream:policy.Decided" satisfies `event-stream:${typeof POLICY_DECIDED_EVENT_TYPE}`,
};

export const unknownRef: ControlEvidenceRef = {
	kind: "event-stream",
	// @ts-expect-error
	ref: "event-stream:data.Classified",
};

export const gatekeeperUnderSecondSpelling: ControlEvidenceRef = {
	kind: "gate",
	// @ts-expect-error
	ref: "gate:gatekeeper.Decided",
};

// @ts-expect-error
export const refOfAnotherKind: ControlEvidenceRef = {
	kind: "gate",
	ref: "artifact:ocsf-export",
};

export function unregisteredEvidenceIsNotAvailable() {
	// @ts-expect-error
	return evaluateControlCoverage(NIST_800_53_SEED_PACK, ["made-up"]);
}
