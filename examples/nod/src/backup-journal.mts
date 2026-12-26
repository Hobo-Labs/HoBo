import { parseBackupEvent } from "./_generated/cue/nod_backup/parse.js";
import type { BackupEvent } from "./_generated/cue/nod_backup/types.js";
import { type Journal, openJournal, readJournal } from "./event-journal.mts";

export type { BackupEvent };

type Of<Type extends BackupEvent["type"]> = Extract<
	BackupEvent,
	{ type: Type }
>["data"];
export type FailureReason = Of<"nod.BackupFailed">["reason"];

export interface BackupReport {
	readonly interrupted: Of<"nod.BackupStarted"> | undefined;
	readonly lastBackup: Of<"nod.BackupCompleted"> | undefined;
	readonly lastFailure: Of<"nod.BackupFailed"> | undefined;
	readonly lastCopy: Of<"nod.BackupCopied"> | undefined;
	readonly lastCopyFailure: Of<"nod.BackupCopyFailed"> | undefined;
	readonly loaded: Of<"nod.BackupRestoreLoaded"> | undefined;
	readonly lastRestore: Of<"nod.BackupRestoreVerified"> | undefined;
}

const nothingRecorded: BackupReport = {
	interrupted: undefined,
	lastBackup: undefined,
	lastFailure: undefined,
	lastCopy: undefined,
	lastCopyFailure: undefined,
	loaded: undefined,
	lastRestore: undefined,
};

function applied(report: BackupReport, event: BackupEvent): BackupReport {
	switch (event.type) {
		case "nod.BackupStarted":
			return { ...report, interrupted: event.data };
		case "nod.BackupServicesRestored":
			return { ...report, interrupted: undefined };
		case "nod.BackupCompleted":
			return { ...report, lastBackup: event.data };
		case "nod.BackupFailed":
			return { ...report, lastFailure: event.data };
		case "nod.BackupCopied":
			return { ...report, lastCopy: event.data };
		case "nod.BackupCopyFailed":
			return { ...report, lastCopyFailure: event.data };
		case "nod.BackupRestoreLoaded":
			return { ...report, loaded: event.data };
		case "nod.BackupRestoreVerified":
			return { ...report, loaded: undefined, lastRestore: event.data };
	}
}

const kind = {
	stream: "nod-backups",
	parse: parseBackupEvent,
	initial: nothingRecorded,
	applied,
};

export type BackupJournal = Journal<BackupEvent, BackupReport>;

export const openBackupJournal = (
	directory: string,
	now: () => number,
): BackupJournal => openJournal(kind, directory, now);

export const readBackupReport = (directory: string) =>
	readJournal<BackupEvent, BackupReport>(kind, directory);
