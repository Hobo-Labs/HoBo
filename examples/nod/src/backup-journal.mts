import { existsSync } from "node:fs";
import "@hobo/data-node-sqlite/install";
import {
	createRuntimeLocalEventStore,
	defaultDbPath,
} from "@hobo/runtime-local";

import { parseBackupEvent } from "./_generated/cue/nod_backup/parse.js";
import type { BackupEvent } from "./_generated/cue/nod_backup/types.js";

const stream = "nod-backups";
const tenant = "nod";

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

export type BackupJournal = ReturnType<typeof openBackupJournal>;

export function openBackupJournal(directory: string, now: () => number) {
	const store = createRuntimeLocalEventStore({
		dataDir: directory,
		clock: { now: () => new Date(now()).toISOString() },
	});
	async function read() {
		let report = nothingRecorded;
		let seq = 0;
		for await (const { type, data, seq: position } of store.read(stream)) {
			report = applied(report, parseBackupEvent({ type, data }));
			seq = position;
		}
		return { report, seq };
	}
	return {
		report: async () => (await read()).report,
		async record(event: BackupEvent) {
			const { type, data } = parseBackupEvent(event);
			const { seq } = await read();
			await store.append(stream, [{ type, v: 1, data: { ...data } }], {
				expectedSeq: seq,
				actor: { kind: "user", id: "nod-owner" },
				tenant,
			});
		},
		close: () => store.close(),
	};
}

export async function readBackupReport(
	directory: string,
): Promise<BackupReport> {
	if (!existsSync(defaultDbPath(directory))) return nothingRecorded;
	const journal = openBackupJournal(directory, Date.now);
	try {
		return await journal.report();
	} finally {
		journal.close();
	}
}
