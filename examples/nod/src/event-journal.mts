import { existsSync } from "node:fs";
import "@hobo/data-node-sqlite/install";
import {
	createRuntimeLocalEventStore,
	defaultDbPath,
} from "@hobo/runtime-local";

interface JournalEvent {
	readonly type: string;
	readonly data: object;
}

interface RecordedEvent {
	readonly type: string;
	readonly data: unknown;
}

export interface JournalKind<Event extends JournalEvent, Report> {
	readonly stream: string;
	readonly parse: (event: RecordedEvent) => Event;
	readonly initial: Report;
	readonly applied: (report: Report, event: Event) => Report;
}

export type Journal<Event extends JournalEvent, Report> = ReturnType<
	typeof openJournal<Event, Report>
>;

export function openJournal<Event extends JournalEvent, Report>(
	{ applied, initial, parse, stream }: JournalKind<Event, Report>,
	directory: string,
	now: () => number,
) {
	const store = createRuntimeLocalEventStore({
		dataDir: directory,
		clock: { now: () => new Date(now()).toISOString() },
	});
	async function read() {
		let report = initial;
		let seq = 0;
		for await (const { type, data, seq: position } of store.read(stream)) {
			report = applied(report, parse({ type, data }));
			seq = position;
		}
		return { report, seq };
	}
	return {
		report: async () => (await read()).report,
		async record(event: Event) {
			const { type, data } = parse(event);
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

export async function readJournal<Event extends JournalEvent, Report>(
	kind: JournalKind<Event, Report>,
	directory: string,
): Promise<Report> {
	if (!existsSync(defaultDbPath(directory))) return kind.initial;
	const journal = openJournal(kind, directory, Date.now);
	try {
		return await journal.report();
	} finally {
		journal.close();
	}
}
