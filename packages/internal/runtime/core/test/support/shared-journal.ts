import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	DurableEventStore,
	EventPosition,
	PositionedEvent,
} from "@hobo/core";
import { openSqlite } from "@hobo/core/sqlite";
import type { EventStoreWriter } from "../../src/replay/store.js";
import type { EventEnvelope } from "../../src/replay/types.js";

const TENANT = "claims";
const PAGE = 2;

export interface JournalConnection
	extends EventStoreWriter,
		Pick<DurableEventStore, "readAll"> {
	close(): void;
}

export interface SharedJournal {
	readonly tenant: string;
	connect(): JournalConnection;
	remove(): void;
}

export function createSharedJournal(): SharedJournal {
	const directory = mkdtempSync(join(tmpdir(), "hobo-shared-journal-"));
	const connections: { close(): void }[] = [];

	function connect(): JournalConnection {
		const db = openSqlite(join(directory, "journal.db"));
		connections.push(db);
		db.exec(
			"CREATE TABLE IF NOT EXISTS events (position INTEGER PRIMARY KEY AUTOINCREMENT, stream TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, envelope TEXT NOT NULL, UNIQUE (stream, seq))",
		);
		function read(stream: string): EventEnvelope[] {
			return db
				.prepare("SELECT envelope FROM events WHERE stream = ? ORDER BY seq")
				.all(stream)
				.map((row) => JSON.parse(String(row.envelope)));
		}
		return {
			close: () => db.close(),
			async append(event, expectedSeq) {
				const inserted = db
					.prepare(
						"INSERT INTO events (stream, seq, type, envelope) SELECT ?, ?, ?, ? WHERE (SELECT COALESCE(MAX(seq), 0) FROM events WHERE stream = ?) = ?",
					)
					.run(
						event.streamId,
						event.seq,
						event.type,
						JSON.stringify(event),
						event.streamId,
						expectedSeq ?? event.seq - 1,
					);
				if (Number(inserted.changes) !== 1)
					throw new Error(`stream head moved for ${event.streamId}`);
			},
			readStream: async (stream) => read(stream),
			readBySeq: async (stream, seq) =>
				read(stream).find((event) => event.seq === seq) ?? null,
			async *readAll(options = {}): AsyncIterable<PositionedEvent> {
				if (options.tenant !== TENANT) return;
				const rows = db
					.prepare(
						"SELECT position, envelope FROM events WHERE position > ? AND type = ? ORDER BY position LIMIT ?",
					)
					.all(options.after ?? 0n, options.filter?.type ?? "", PAGE);
				for (const row of rows)
					yield {
						position: BigInt(Number(row.position)) as EventPosition,
						event: JSON.parse(String(row.envelope)),
					};
			},
		};
	}

	return {
		tenant: TENANT,
		connect,
		remove() {
			for (const connection of connections)
				try {
					connection.close();
				} catch {}
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

export function stopHostAt(
	journal: EventStoreWriter,
	type: string,
): EventStoreWriter {
	let stopped = false;
	return {
		readStream: async (stream) => {
			if (stopped) throw new Error("host stopped");
			return journal.readStream(stream);
		},
		readBySeq: (stream, seq) => journal.readBySeq(stream, seq),
		async append(event, expectedSeq) {
			stopped ||= event.type === type;
			if (stopped) throw new Error("host stopped");
			await journal.append(event, expectedSeq);
		},
	};
}

export function manualClock(startMs = 1_000) {
	let current = startMs;
	return {
		now: () => new Date(current).toISOString(),
		nowMs: () => current,
		advance(byMs: number) {
			current += byMs;
		},
	};
}
