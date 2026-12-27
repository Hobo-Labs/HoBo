import {
	closeSync,
	constants,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isJsonString } from "@hobo/core/json";
import { openSqlite } from "@hobo/core/sqlite";
import { createSqliteConnectionDriver } from "./connection-driver.js";
import type { SqliteDriver } from "./driver.js";
import { inspectJournalSchema, JournalFormatError } from "./open.js";
import { NATIVE_PRAGMAS } from "./schema.js";

export interface NodeSqliteDriverOptions {
	readonly path: string;
}

interface DatabaseSyncOpenOptions {
	readonly readBigInts?: boolean;
	readonly timeout?: number;
}

export function createNodeSqliteDriver(
	options: NodeSqliteDriverOptions,
): SqliteDriver {
	mkdirSync(dirname(options.path), { recursive: true });
	if (
		!fileState(options.path) &&
		["-wal", "-shm", "-journal"].some((suffix) =>
			fileState(options.path + suffix),
		) &&
		!fileState(options.path)
	)
		throw new JournalFormatError("SQLite sidecars exist without a main file");
	const openOptions: DatabaseSyncOpenOptions = {
		readBigInts: true,
		timeout: NATIVE_PRAGMAS.busy_timeout,
	};
	const db = openSqlite(options.path, openOptions);
	try {
		const main = db
			.prepare("PRAGMA database_list")
			.all()
			.find((entry) => entry.name === "main");
		if (!isJsonString(main?.file) || main.file.length === 0)
			throw new TypeError(
				"native SQLite driver requires a persistent file; use the memory driver for ephemeral storage",
			);
		const path = realpathSync(main.file);
		const driver = createSqliteConnectionDriver(db, "node");
		return {
			...driver,
			previewJournal: () => previewNativeJournal(path),
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

function fileState(path: string): string {
	const file = statSync(path, { bigint: true, throwIfNoEntry: false });
	return file ? `${file.dev}-${file.ino}-${file.size}-${file.ctimeNs}` : "";
}

const SQLITE_READONLY_ROLLBACK = 776;

function hasJournalHeader(journal: string): boolean {
	try {
		const fd = openSync(journal, "r");
		try {
			const first = new Uint8Array(1);
			return readSync(fd, first) === 1 && first[0] !== 0;
		} finally {
			closeSync(fd);
		}
	} catch {
		return false;
	}
}

function needsReplay(path: string): boolean {
	if (
		fileState(`${path}-wal`) ||
		fileState(`${path}-shm`) ||
		!hasJournalHeader(`${path}-journal`)
	)
		return false;
	const url = pathToFileURL(path);
	url.search = "mode=ro";
	const db = openSqlite(url.href, { readOnly: true, timeout: 0 });
	try {
		db.prepare("PRAGMA schema_version").get();
		return false;
	} catch (error) {
		return (
			error instanceof Error &&
			"errcode" in error &&
			error.errcode === SQLITE_READONLY_ROLLBACK
		);
	} finally {
		db.close();
	}
}

function lastWrite(path: string): string {
	const file = statSync(path, { bigint: true, throwIfNoEntry: false });
	return file ? `${file.dev}-${file.ino}-${file.size}-${file.mtimeNs}` : "";
}

function rollbackJournalRemains(path: string): boolean {
	const journal = `${path}-journal`;
	const deadline = performance.now() + NATIVE_PRAGMAS.busy_timeout;
	const pause = new Int32Array(new SharedArrayBuffer(4));
	let abandoned = "";
	for (;;) {
		const found = lastWrite(journal);
		if (!found) return false;
		if (performance.now() >= deadline) return true;
		const unowned = needsReplay(path) ? found : "";
		if (unowned && unowned === abandoned) return true;
		abandoned = unowned;
		Atomics.wait(pause, 0, 0, 10);
	}
}

function inspectReadonly(path: string, immutable: boolean): void {
	const url = pathToFileURL(path);
	url.search = immutable ? "mode=ro&immutable=1" : "mode=ro";
	const db = openSqlite(url.href, { readOnly: true });
	try {
		inspectJournalSchema(createSqliteConnectionDriver(db, "node"));
	} finally {
		db.close();
	}
}

function inspectLive(path: string): void {
	const url = pathToFileURL(path);
	url.search = "mode=ro";
	const db = openSqlite(url.href, {
		readOnly: true,
		timeout: NATIVE_PRAGMAS.busy_timeout,
	});
	try {
		db.exec("BEGIN");
		inspectJournalSchema(createSqliteConnectionDriver(db, "node"));
	} finally {
		db.close();
	}
}

function reportingFormat(inspect: () => void): void {
	try {
		inspect();
	} catch (error) {
		if (error instanceof JournalFormatError) throw error;
		throw new JournalFormatError(
			`read-only schema inspection failed: ${String(error)}`,
		);
	}
}

function inspectCopy(path: string): void {
	const directory = mkdtempSync(join(tmpdir(), "hobo-schema-inspection-"));
	try {
		const preview = join(directory, "journal.sqlite");
		copyFileSync(path, preview, constants.COPYFILE_FICLONE);
		copyFileSync(`${path}-wal`, `${preview}-wal`, constants.COPYFILE_FICLONE);
		inspectReadonly(preview, false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function previewNativeJournal(path: string): void {
	const wal = `${path}-wal`;
	for (let attempt = 0; attempt < 3; attempt++) {
		if (rollbackJournalRemains(path))
			throw new JournalFormatError(
				"a rollback journal requires an offline integrity check",
			);
		const before = fileState(path);
		const walBefore = fileState(wal);
		if (!walBefore && fileState(`${path}-shm`) && !fileState(wal))
			throw new JournalFormatError(
				"a shared-memory sidecar exists without its WAL",
			);
		try {
			reportingFormat(() =>
				walBefore ? inspectCopy(path) : inspectReadonly(path, true),
			);
		} catch (error) {
			if (before !== fileState(path) || walBefore !== fileState(wal)) continue;
			throw error;
		}
		if (before === fileState(path) && walBefore === fileState(wal)) return;
	}
	reportingFormat(() => inspectLive(path));
}
