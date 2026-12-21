import { fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { openSqlite } from "@hobo/core/sqlite";
import { z } from "zod";
import { type AgentEvent, AgentEventSchema } from "./_generated/agent_pb.js";
import {
	type AgentJournal,
	checkedKey,
	eventKey,
	eventTokens,
	SETTLING_EVENT_TYPES,
} from "./journal.js";

const Row = z.object({ body: z.string() });
const Total = z.object({ tokens: z.number().nullable() });

export function createSqliteJournal(
	path: string,
): AgentJournal & { close(): void } {
	const db = openSqlite(path);
	db.exec(`
		PRAGMA journal_mode = WAL;
		CREATE TABLE IF NOT EXISTS agent_events (
			position INTEGER PRIMARY KEY AUTOINCREMENT,
			id TEXT NOT NULL UNIQUE,
			type TEXT NOT NULL,
			at TEXT NOT NULL,
			repository TEXT NOT NULL,
			key TEXT NOT NULL,
			tokens INTEGER NOT NULL,
			body TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS agent_events_key ON agent_events (key, position);
		CREATE INDEX IF NOT EXISTS agent_events_latest ON agent_events (repository, type, position);
		CREATE INDEX IF NOT EXISTS agent_events_token_window ON agent_events (unixepoch(at, 'subsec'), tokens);
		CREATE INDEX IF NOT EXISTS agent_events_recent ON agent_events (repository, type, unixepoch(at, 'subsec'));
	`);
	const placeholders = SETTLING_EVENT_TYPES.map(() => "?").join(", ");
	const insert =
		db.prepare(`INSERT OR IGNORE INTO agent_events (id, type, at, repository, key, tokens, body)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`);
	const byKey = db.prepare("SELECT 1 FROM agent_events WHERE key = ? LIMIT 1");
	const settlement = db.prepare(
		`SELECT body FROM agent_events WHERE key = ? AND type IN (${placeholders}) ORDER BY position LIMIT 1`,
	);
	const spend = db.prepare(
		"SELECT SUM(tokens) AS tokens FROM agent_events WHERE unixepoch(at, 'subsec') >= unixepoch(?, 'subsec')",
	);
	const latest = db.prepare(
		"SELECT body FROM agent_events WHERE repository = ? AND type = ? ORDER BY position DESC LIMIT 1",
	);
	const checked = db.prepare(
		"SELECT body FROM agent_events WHERE key = ? ORDER BY position DESC LIMIT 1",
	);
	const windowEvents = db.prepare(
		"SELECT body FROM agent_events WHERE repository = ? AND type = ? AND unixepoch(at, 'subsec') >= unixepoch(?, 'subsec') ORDER BY position",
	);
	const allEvents = db.prepare(
		"SELECT body FROM agent_events ORDER BY position",
	);
	const decode = (row: ReturnType<typeof Row.parse>): AgentEvent =>
		fromJsonString(AgentEventSchema, row.body);
	const one = (statement: typeof latest, ...values: (string | number)[]) => {
		const row = statement.get(...values);
		return row === undefined ? undefined : decode(Row.parse(row));
	};
	return {
		async append(event) {
			insert.run(
				event.id,
				event.type,
				event.at,
				event.repository,
				eventKey(event),
				eventTokens(event),
				toJsonString(AgentEventSchema, event),
			);
		},
		async has(key) {
			return key !== "" && byKey.get(key) !== undefined;
		},
		async settled(key) {
			return one(settlement, key, ...SETTLING_EVENT_TYPES)?.resolution;
		},
		async tokensSince(since) {
			const row = spend.get(since);
			return Total.parse(row).tokens ?? 0;
		},
		async latest(repository, type) {
			return one(latest, repository, type);
		},
		async latestChecked(resolutionKey) {
			return one(checked, checkedKey(resolutionKey));
		},
		async recent(repository, type, since) {
			return windowEvents
				.all(repository, type, since)
				.map((row) => decode(Row.parse(row)));
		},
		async events() {
			return allEvents.all().map((row) => decode(Row.parse(row)));
		},
		close() {
			db.close();
		},
	};
}
