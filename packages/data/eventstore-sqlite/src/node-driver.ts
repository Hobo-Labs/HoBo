/**
 * Node.js node:sqlite DatabaseSync adapter.
 * Production callers should use this only behind a serialized storage worker.
 */

import {
	constants,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type {
	SqliteDriver,
	SqliteRow,
	SqliteRunResult,
	SqliteStatement,
	SqliteValue,
} from "./driver.js";
import { isJsonBigInt, isJsonNumber, isJsonString } from "./json.js";
import { inspectJournalSchema, JournalFormatError } from "./open.js";
import { NATIVE_PRAGMAS } from "./schema.js";

export interface NodeSqliteDriverOptions {
	readonly path: string;
	readonly disableExtensions?: boolean;
}

interface DatabaseSyncOpenOptions {
	readonly readBigInts?: boolean;
}

interface LoadExtensionHost {
	enableLoadExtension?: (enabled: boolean) => void;
}

interface SqliteNativeRunResult {
	changes: number | bigint;
	lastInsertRowid: number | bigint;
}

type NativeBindValue = Exclude<SqliteValue, boolean>;

export function createNodeSqliteDriver(
	options: NodeSqliteDriverOptions,
): SqliteDriver {
	mkdirSync(dirname(options.path), { recursive: true });
	if (
		options.path !== ":memory:" &&
		!fileState(options.path) &&
		["-wal", "-shm", "-journal"].some((suffix) =>
			fileState(options.path + suffix),
		)
	)
		throw new JournalFormatError("SQLite sidecars exist without a main file");
	const openOptions: DatabaseSyncOpenOptions = { readBigInts: true };
	const db = new DatabaseSync(options.path, openOptions);
	disableExtensions(db, options.disableExtensions);
	const driver = wrapDatabaseSync(db, "node");
	if (options.path === ":memory:") return driver;
	return {
		...driver,
		previewJournal: () => previewNativeJournal(realpathSync(options.path)),
	};
}

function fileState(path: string): string {
	const file = statSync(path, { bigint: true, throwIfNoEntry: false });
	return file ? `${file.dev}-${file.ino}-${file.size}-${file.ctimeNs}` : "";
}

function inspectReadonly(path: string, immutable: boolean): void {
	const url = pathToFileURL(path);
	url.search = immutable ? "mode=ro&immutable=1" : "mode=ro";
	const db = new DatabaseSync(url.href, { readOnly: true });
	try {
		inspectJournalSchema(wrapDatabaseSync(db, "node"));
	} finally {
		db.close();
	}
}

/** Opening a WAL normally can create or change its shared-memory file, even for a read.
 * Inspect rejected layouts without acquiring any SQLite handle on their sidecars. */
function previewNativeJournal(path: string): void {
	const wal = `${path}-wal`;
	for (let attempt = 0; attempt < 3; attempt++) {
		const before = fileState(path);
		const walBefore = fileState(wal);
		if (fileState(`${path}-journal`))
			throw new JournalFormatError(
				"a rollback journal requires an offline integrity check",
			);
		if (!walBefore && fileState(`${path}-shm`))
			throw new JournalFormatError(
				"a shared-memory sidecar exists without its WAL",
			);
		try {
			if (walBefore) {
				// An immutable handle ignores the WAL. Let SQLite replay a private, stable
				// copy instead, including commits that exist only in a crash-closed WAL.
				const directory = mkdtempSync(
					join(tmpdir(), "hobo-schema-inspection-"),
				);
				try {
					const preview = join(directory, "journal.sqlite");
					copyFileSync(path, preview, constants.COPYFILE_FICLONE);
					copyFileSync(wal, `${preview}-wal`, constants.COPYFILE_FICLONE);
					inspectReadonly(preview, false);
				} finally {
					rmSync(directory, { recursive: true, force: true });
				}
			} else {
				inspectReadonly(path, true);
			}
		} catch (error) {
			if (before !== fileState(path) || walBefore !== fileState(wal)) continue;
			if (error instanceof JournalFormatError) throw error;
			throw new JournalFormatError(
				`read-only schema inspection failed: ${String(error)}`,
			);
		}
		if (before === fileState(path) && walBefore === fileState(wal)) return;
	}
	throw new JournalFormatError(
		"database changed during schema inspection; retry after writers are idle",
	);
}

export function createMemoryNodeSqliteDriver(
	options: { readonly disableExtensions?: boolean } = {},
): SqliteDriver {
	const openOptions: DatabaseSyncOpenOptions = { readBigInts: true };
	const db = new DatabaseSync(":memory:", openOptions);
	disableExtensions(db, options.disableExtensions);
	applyNodePragmas(db);
	return wrapDatabaseSync(db, "memory");
}

function applyNodePragmas(db: DatabaseSync): void {
	db.exec(`PRAGMA journal_mode = ${NATIVE_PRAGMAS.journal_mode}`);
	db.exec(`PRAGMA synchronous = ${NATIVE_PRAGMAS.synchronous}`);
	db.exec(`PRAGMA foreign_keys = ${NATIVE_PRAGMAS.foreign_keys}`);
	db.exec(`PRAGMA busy_timeout = ${NATIVE_PRAGMAS.busy_timeout}`);
}

function disableExtensions(db: DatabaseSync, disable?: boolean): void {
	if (disable === false) return;
	if (!("enableLoadExtension" in db)) return;
	const host: LoadExtensionHost = db;
	if (host.enableLoadExtension instanceof Function) {
		host.enableLoadExtension(false);
	}
}

function wrapDatabaseSync(
	db: DatabaseSync,
	kind: SqliteDriver["kind"],
): SqliteDriver {
	return {
		kind,
		exec(sql: string) {
			db.exec(sql);
		},
		prepare(sql: string): SqliteStatement {
			const stmt = db.prepare(sql);
			return {
				run(...params: SqliteValue[]): SqliteRunResult {
					const normalized = normalizeParams(params);
					const raw = stmt.run(...normalized);
					const result: SqliteNativeRunResult = raw;
					const changes = isJsonBigInt(result.changes)
						? Number(result.changes)
						: result.changes;
					return {
						changes,
						lastInsertRowid: result.lastInsertRowid,
					};
				},
				get(...params: SqliteValue[]) {
					const normalized = normalizeParams(params);
					const row = stmt.get(...normalized);
					if (row === undefined) return undefined;
					const mapped: SqliteRow = row;
					return mapped;
				},
				all(...params: SqliteValue[]) {
					const normalized = normalizeParams(params);
					const rows = stmt.all(...normalized);
					const mapped: SqliteRow[] = rows;
					return mapped;
				},
			};
		},
		beginImmediate() {
			db.exec("BEGIN IMMEDIATE");
		},
		commit() {
			db.exec("COMMIT");
		},
		rollback() {
			db.exec("ROLLBACK");
		},
		pragma(name: string, value?: string | number) {
			if (value === undefined) {
				const row = db.prepare(`PRAGMA ${name}`).get();
				if (!row) return null;
				const v = Object.values(row)[0];
				if (isJsonString(v) || isJsonNumber(v)) return v;
				return v === null || v === undefined ? null : String(v);
			}
			db.exec(`PRAGMA ${name} = ${value}`);
			return value;
		},
		close() {
			db.close();
		},
	};
}

function normalizeParams(params: SqliteValue[]): NativeBindValue[] {
	return params.map((value) => {
		if (value === true) return 1;
		if (value === false) return 0;
		return value;
	});
}
