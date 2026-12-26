import { existsSync } from "node:fs";
import { join } from "node:path";
import "@hobo/data-node-sqlite/install";
import {
	createRuntimeLocalEventStore,
	defaultDbPath,
} from "@hobo/runtime-local";

import { parseUpgradeEvent } from "./_generated/cue/nod_upgrade/parse.js";
import type { UpgradeEvent } from "./_generated/cue/nod_upgrade/types.js";

const stream = "nod-upgrades";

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

export type UpgradeJournal = ReturnType<typeof openUpgradeJournal>;

export function openUpgradeJournal(directory: string, now: () => number) {
	const store = createRuntimeLocalEventStore({
		dataDir: directory,
		clock: { now: () => new Date(now()).toISOString() },
	});
	async function read() {
		let report = nothingRecorded;
		let seq = 0;
		for await (const { type, data, seq: position } of store.read(stream)) {
			report = applied(report, parseUpgradeEvent({ type, data }));
			seq = position;
		}
		return { report, seq };
	}
	return {
		report: async () => (await read()).report,
		async record(event: UpgradeEvent) {
			const { type, data } = parseUpgradeEvent(event);
			const { seq } = await read();
			await store.append(stream, [{ type, v: 1, data: { ...data } }], {
				expectedSeq: seq,
				actor: { kind: "user", id: "nod-owner" },
				tenant: "nod",
			});
		},
		close: () => store.close(),
	};
}

export async function readUpgradeReport(home: string): Promise<UpgradeReport> {
	const { journal: directory } = upgradeLayout(home);
	if (!existsSync(defaultDbPath(directory))) return nothingRecorded;
	const journal = openUpgradeJournal(directory, Date.now);
	try {
		return await journal.report();
	} finally {
		journal.close();
	}
}
