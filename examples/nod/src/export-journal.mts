import { join } from "node:path";

import { parseExportEvent } from "./_generated/cue/nod_export/parse.js";
import type { ExportEvent } from "./_generated/cue/nod_export/types.js";
import { type Journal, openJournal, readJournal } from "./event-journal.mts";

type Of<Type extends ExportEvent["type"]> = Extract<
	ExportEvent,
	{ type: Type }
>["data"];

export type RefusalReason = Of<"nod.ExportRefused">["reason"];

export interface ExportRecord {
	readonly created: Of<"nod.ExportCreated">;
	readonly retrieved: readonly Of<"nod.ExportRetrieved">[];
	readonly refused: readonly Of<"nod.ExportRefused">[];
	readonly expired?: Of<"nod.ExportExpired">;
	readonly revoked?: Of<"nod.ExportRevoked">;
}

export type ExportReport = readonly ExportRecord[];

export const exportOf = (report: ExportReport, exportId: string) =>
	report.find(({ created }) => created.exportId === exportId);

function applied(report: ExportReport, event: ExportEvent): ExportReport {
	const { data, type } = event;
	if (type === "nod.ExportCreated")
		return [...report, { created: data, retrieved: [], refused: [] }];
	const record = exportOf(report, data.exportId);
	if (!record) return report;
	const amended = (change: Partial<ExportRecord>) =>
		report.map((each) => (each === record ? { ...each, ...change } : each));
	switch (type) {
		case "nod.ExportRetrieved":
			return amended({ retrieved: [...record.retrieved, data] });
		case "nod.ExportRefused":
			return amended({ refused: [...record.refused, data] });
		case "nod.ExportExpired":
			return amended({ expired: data });
		case "nod.ExportRevoked":
			return amended({ revoked: data });
	}
}

const kind = {
	stream: "nod-exports",
	parse: parseExportEvent,
	initial: [],
	applied,
};

export function exportLayout(home: string, id: string) {
	const root = join(home, "exports", "nod", id);
	return {
		root,
		journal: join(root, "journal"),
		assets: join(root, "assets"),
		sealed: join(root, "sealed"),
		work: join(root, "work"),
	};
}

export type ExportJournal = Journal<ExportEvent, ExportReport>;

export const openExportJournal = (
	directory: string,
	now: () => number,
): ExportJournal =>
	openJournal<ExportEvent, ExportReport>(kind, directory, now);

export const readExportReport = (directory: string) =>
	readJournal<ExportEvent, ExportReport>(kind, directory);
