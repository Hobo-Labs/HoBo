import { EventStoreError } from "@hobo/core/eventstore";
import { asNumber, asText, type SqliteDriver } from "./driver.js";
import {
	JOURNAL_SCHEMA_SQL,
	NATIVE_PRAGMAS,
	SCHEMA_VERSION,
} from "./schema.js";

export class JournalFormatError extends EventStoreError {
	constructor(detail: string) {
		super(
			"UNSUPPORTED_SCHEMA_VERSION",
			`Cannot open SQLite journal: ${detail}. Use a new database path or prepare a separate, verified current-format copy.`,
		);
		this.name = "JournalFormatError";
	}
}

function catalogSql(sql: string): string {
	return sql
		.trim()
		.replace(/\s+/g, " ")
		.replace(/ IF NOT EXISTS /, " ");
}
const objects = new Map<string, string>();
for (const statement of JOURNAL_SCHEMA_SQL.split(";")) {
	const sql = catalogSql(statement);
	if (!sql) continue;
	const name = /^CREATE (?:TABLE|INDEX) (\w+) /i.exec(sql)?.[1];
	if (!name) throw new Error(`Unrecognized journal schema declaration: ${sql}`);
	objects.set(name, sql);
}

export function inspectJournalSchema(db: SqliteDriver): "empty" | "current" {
	const version = asNumber(
		db.prepare("PRAGMA user_version").get()?.user_version,
		"user_version",
	);
	const rows = db
		.prepare("SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL")
		.all();
	const present = new Map<string, string>();
	for (const row of rows) {
		const name = asText(row.name, "name").toLowerCase();
		if (objects.has(name))
			present.set(name, catalogSql(asText(row.sql, "sql")));
	}
	if (version === 0 && present.size === 0) return "empty";
	if (version !== SCHEMA_VERSION)
		throw new JournalFormatError(
			`unsupported user_version ${version} with ${present.size} journal objects`,
		);
	for (const [name, sql] of objects)
		if (present.get(name) !== sql)
			throw new JournalFormatError(
				`missing or incompatible journal object ${name}`,
			);
	return "current";
}

function inspectSnapshot(db: SqliteDriver): "empty" | "current" {
	db.exec("BEGIN");
	try {
		return inspectJournalSchema(db);
	} finally {
		db.rollback();
	}
}

const WAL_ATTEMPTS = 20;
function enterWal(db: SqliteDriver): void {
	for (let attempt = 1; ; attempt++) {
		try {
			db.exec(`PRAGMA journal_mode = ${NATIVE_PRAGMAS.journal_mode}`);
			return;
		} catch (error) {
			if (attempt === WAL_ATTEMPTS || !/database is locked/.test(String(error)))
				throw error;
			db.exec("BEGIN EXCLUSIVE");
			db.rollback();
		}
	}
}

export function openJournal(db: SqliteDriver, nativePragmas: boolean): void {
	db.previewJournal?.("open");
	const state = inspectSnapshot(db);
	if (nativePragmas && (db.kind === "node" || db.kind === "browser")) {
		const { journal_mode: _, ...pragmas } = NATIVE_PRAGMAS;
		enterWal(db);
		for (const [name, value] of Object.entries(pragmas))
			db.exec(`PRAGMA ${name} = ${value}`);
	} else {
		db.exec("PRAGMA foreign_keys = ON");
	}
	if (state === "current") return;
	db.beginImmediate();
	try {
		if (inspectJournalSchema(db) === "empty") {
			db.exec(JOURNAL_SCHEMA_SQL);
			db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
		}
		db.commit();
	} catch (error) {
		db.rollback();
		throw error;
	}
}
