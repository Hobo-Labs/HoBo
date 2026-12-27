import {
	type ContinuityPolicy,
	continuity,
	readContinuity,
} from "@hobo-labs/sdk";

export const CD_CONTINUITY = Object.freeze({
	journal: continuity({ tier: "standard", standbys: 2 }),
	config: continuity({ tier: "rebuildable" }),
});

export function cdJournalContinuity(): ContinuityPolicy {
	const policy = readContinuity([CD_CONTINUITY.journal]);
	if (policy === null) throw new Error("the CD journal declares no continuity");
	return policy;
}
