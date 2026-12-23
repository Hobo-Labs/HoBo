import type {
	UpgradeRolloutJournal,
	UpgradeRolloutPorts,
} from "../src/index.js";

declare const complete: UpgradeRolloutPorts;
declare const withoutErasureReplay: Omit<UpgradeRolloutPorts, "replayErasures">;
declare const withoutLease: Omit<UpgradeRolloutPorts, "lease">;

declare const withoutCount: Omit<UpgradeRolloutJournal, "count">;

export const accepted: UpgradeRolloutPorts = complete;

// @ts-expect-error
export const cannotRestore: UpgradeRolloutPorts = withoutErasureReplay;

// @ts-expect-error
export const cannotFence: UpgradeRolloutPorts = withoutLease;

// @ts-expect-error
export const cannotCheckLead: UpgradeRolloutJournal = withoutCount;
