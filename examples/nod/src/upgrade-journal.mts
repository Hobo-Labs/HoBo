import { join } from "node:path";

import { parseUpgradeEvent } from "./_generated/cue/nod_upgrade/parse.js";
import type { UpgradeEvent } from "./_generated/cue/nod_upgrade/types.js";
import { type Journal, openJournal, readJournal } from "./event-journal.mts";

type Of<Type extends UpgradeEvent["type"]> = Extract<
	UpgradeEvent,
	{ type: Type }
>["data"];

export type Prepared = Of<"nod.UpgradePrepared">;
export type Observation = Of<"nod.UpgradeVerified">["after"];
export type FailureReason = Of<"nod.UpgradeFailed">["reason"];

export interface Attempt {
	readonly started: Of<"nod.UpgradeStarted">;
	readonly migration?: Of<"nod.UpgradeMigrationStarted">;
	readonly undone?: Of<"nod.UpgradeUndone">;
	readonly verified?: Of<"nod.UpgradeVerified">;
	readonly failed?: Of<"nod.UpgradeFailed">;
	readonly recovered?: Of<"nod.UpgradeRecovered">;
}

export interface UpgradeReport {
	readonly canaries: ReadonlySet<string>;
	readonly prepared: Prepared | undefined;
	readonly attempts: readonly Attempt[];
}

const nothingRecorded: UpgradeReport = {
	canaries: new Set(),
	prepared: undefined,
	attempts: [],
};

function amended(
	report: UpgradeReport,
	project: string,
	change: Omit<Attempt, "started">,
): UpgradeReport {
	const at = report.attempts.findIndex(
		({ started }) => started.project === project,
	);
	return {
		...report,
		attempts: report.attempts.map((attempt, index) =>
			index === at ? { ...attempt, ...change } : attempt,
		),
	};
}

function applied(report: UpgradeReport, event: UpgradeEvent): UpgradeReport {
	const { data, type } = event;
	switch (type) {
		case "nod.UpgradeCanaryCreated":
			return {
				...report,
				canaries: new Set([...report.canaries, data.project]),
			};
		case "nod.UpgradePrepared":
			return { ...report, prepared: data };
		case "nod.UpgradeStarted":
			return { ...report, attempts: [{ started: data }, ...report.attempts] };
		case "nod.UpgradeMigrationStarted":
			return amended(report, data.project, { migration: data });
		case "nod.UpgradeUndone":
			return amended(report, data.project, { undone: data });
		case "nod.UpgradeVerified":
			return amended(report, data.project, { verified: data });
		case "nod.UpgradeFailed":
			return amended(report, data.project, { failed: data });
		case "nod.UpgradeRecovered":
			return amended(report, data.project, { recovered: data });
	}
}

export const upgradeLayout = (home: string) => {
	const root = join(home, "upgrades", "nod");
	return {
		root,
		journal: join(root, "journal"),
		assets: join(root, "assets"),
	};
};

const kind = {
	stream: "nod-upgrades",
	parse: parseUpgradeEvent,
	initial: nothingRecorded,
	applied,
};

export type UpgradeJournal = Journal<UpgradeEvent, UpgradeReport>;

export const openUpgradeJournal = (
	directory: string,
	now: () => number,
): UpgradeJournal => openJournal(kind, directory, now);

export const readUpgradeReport = (home: string) =>
	readJournal<UpgradeEvent, UpgradeReport>(kind, upgradeLayout(home).journal);
