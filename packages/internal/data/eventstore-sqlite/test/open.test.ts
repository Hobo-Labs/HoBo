import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { installSqliteProvider, sqliteProvider } from "@hobo/core/sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
	createMemoryNodeSqliteDriver,
	createNodeSqliteDriver,
	JOURNAL_SCHEMA_SQL,
	JournalFormatError,
	SqliteJournal,
} from "../src/index.js";

const directories: string[] = [];
function directory() {
	const dir = mkdtempSync(join(tmpdir(), "hobo-journal-format-"));
	directories.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
const suffixes = ["", "-wal", "-shm", "-journal"];
function fingerprint(path: string) {
	return Object.fromEntries(
		suffixes
			.filter((s) => existsSync(path + s))
			.map((s) => [
				s,
				createHash("sha256")
					.update(readFileSync(path + s))
					.digest("hex"),
			]),
	);
}
function disk(sql: string) {
	const path = join(directory(), "journal.sqlite");
	const db = new DatabaseSync(path);
	try {
		db.exec(sql);
	} finally {
		db.close();
	}
	return path;
}
function walCopy(base: string, change: string) {
	const original = disk(base);
	const path = join(directory(), "journal.sqlite");
	const db = new DatabaseSync(original);
	try {
		db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
		db.exec(change);
		for (const s of ["", "-wal", "-shm"]) copyFileSync(original + s, path + s);
	} finally {
		db.close();
	}
	return path;
}
function refused(path: string) {
	const before = fingerprint(path);
	const driver = createNodeSqliteDriver({ path });
	try {
		expect(() => new SqliteJournal(driver)).toThrow(JournalFormatError);
	} finally {
		driver.close();
	}
	expect(fingerprint(path)).toEqual(before);
}
function whileWriting(path: string, open: () => void): number {
	const provider = sqliteProvider();
	const writer = new DatabaseSync(path);
	let inspections = 0;
	try {
		writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE ticks(id)");
		installSqliteProvider({
			...provider,
			open(location, options) {
				if (options?.readOnly) {
					inspections++;
					writer.exec("INSERT INTO ticks VALUES (1)");
				}
				return provider.open(location, options);
			},
		});
		open();
	} finally {
		installSqliteProvider(provider);
		writer.close();
	}
	return inspections;
}
const current = `${JOURNAL_SCHEMA_SQL} PRAGMA user_version=2;`;
describe("current SQLite journal format", () => {
	it("rolls back an interrupted initialization before publishing the schema stamp", () => {
		const db = createMemoryNodeSqliteDriver();
		try {
			db.exec("CREATE TABLE app_rows(id)");
			const failing = {
				...db,
				exec(sql: string) {
					if (sql === JOURNAL_SCHEMA_SQL) {
						db.exec("CREATE TABLE streams(stream_id TEXT)");
						throw new Error("interrupted schema installation");
					}
					db.exec(sql);
				},
			};
			expect(() => new SqliteJournal(failing)).toThrow(
				"interrupted schema installation",
			);
			expect(Number(db.pragma("user_version"))).toBe(0);
			expect(
				db
					.prepare("SELECT name FROM sqlite_schema WHERE type='table'")
					.all()
					.map((row) => row.name),
			).toEqual(["app_rows"]);
			new SqliteJournal(db);
			expect(Number(db.pragma("user_version"))).toBe(2);
		} finally {
			db.close();
		}
	});

	it("adds the journal beside independent data and keeps its strict, fenced, WAL schema on reopen", () => {
		const path = disk(
			"CREATE TABLE app_rows(id INTEGER PRIMARY KEY, label TEXT); INSERT INTO app_rows VALUES (1,'keep');",
		);
		for (let open = 0; open < 2; open++) {
			const driver = createNodeSqliteDriver({ path });
			const journal = new SqliteJournal(driver);
			try {
				expect(String(driver.pragma("journal_mode"))).toBe("wal");
				expect(Number(driver.pragma("synchronous"))).toBe(2);
				expect(Number(driver.pragma("foreign_keys"))).toBe(1);
				expect(Number(driver.pragma("user_version"))).toBe(2);
				expect(driver.prepare("SELECT label FROM app_rows").get()?.label).toBe(
					"keep",
				);
				expect(() =>
					driver.exec("INSERT INTO streams VALUES ('bad',-1,0,'now','now')"),
				).toThrow();
				expect(() =>
					driver.exec(
						"INSERT INTO snapshots VALUES ('absent',0,'json-v1',X'30','now')",
					),
				).toThrow();
				if (open === 0)
					driver.exec(
						"INSERT INTO streams VALUES ('outstanding',0,4,'now','now')",
					);
				expect(journal.getStreamHead("outstanding")?.ownerEpoch).toBe(4n);
			} finally {
				journal.close();
			}
		}
	});
	it.each([
		[
			"unsupported unstamped event table",
			"CREATE TABLE events(id TEXT, data TEXT);",
		],
		["unknown stamp", "CREATE TABLE unrelated(x); PRAGMA user_version=3;"],
		["unstamped journal", JOURNAL_SCHEMA_SQL],
		[
			"stamp with a partial journal",
			"CREATE TABLE streams(stream_id TEXT); PRAGMA user_version=2;",
		],
		[
			"current stamp with a missing index",
			`${current}DROP INDEX events_type_position;`,
		],
		[
			"current stamp with weakened constraints",
			JOURNAL_SCHEMA_SQL.replace("CHECK (seq > 0)", "CHECK (seq >= 0)") +
				" PRAGMA user_version=2;",
		],
		["a conflicting view", "CREATE VIEW events AS SELECT 1 AS id;"],
	])("refuses %s while preserving the entire input", (_label, sql) =>
		refused(disk(sql)),
	);
	it("refuses an orphaned WAL without creating its missing main file", () => {
		const path = join(directory(), "missing.sqlite");
		writeFileSync(`${path}-wal`, "unclaimed sidecar");
		const before = fingerprint(path);
		expect(() => createNodeSqliteDriver({ path })).toThrow(JournalFormatError);
		expect(fingerprint(path)).toEqual(before);
	});
	it("provides a recovery path for an unreadable database without rewriting it", () => {
		const path = join(directory(), "invalid.sqlite");
		writeFileSync(path, "not a SQLite journal".repeat(20));
		refused(path);
	});
	it("refuses an unsupported WAL without generating its missing SHM file", () => {
		const path = walCopy(
			"CREATE TABLE app_rows(id)",
			"CREATE TABLE events(id,data)",
		);
		rmSync(`${path}-shm`);
		refused(path);
	});

	it("refuses a conflicting object committed only in the WAL without touching main, WAL or SHM", () => {
		const path = walCopy(
			"CREATE TABLE app_rows(id)",
			"CREATE TABLE events(id,data)",
		);
		expect(Object.keys(fingerprint(path))).toEqual(["", "-wal", "-shm"]);
		refused(path);
	});
	it("refuses a previously current journal whose latest WAL weakens the format", () => {
		refused(walCopy(current, "DROP INDEX events_stream_seq"));
	});
	it("reads the current schema from a committed WAL even when the main file has no journal", () => {
		const path = walCopy(
			"CREATE TABLE app_rows(id)",
			`${current}INSERT INTO streams VALUES ('pending',0,9,'now','now');`,
		);
		const journal = new SqliteJournal(createNodeSqliteDriver({ path }));
		try {
			expect(journal.getStreamHead("pending")?.ownerEpoch).toBe(9n);
		} finally {
			journal.close();
		}
	});

	it("opens a current journal that another connection never stops writing", () => {
		const path = disk(
			`${current}INSERT INTO streams VALUES ('held',0,7,'now','now');`,
		);
		const inspections = whileWriting(path, () => {
			const journal = new SqliteJournal(createNodeSqliteDriver({ path }));
			try {
				expect(journal.getStreamHead("held")?.ownerEpoch).toBe(7n);
			} finally {
				journal.close();
			}
		});
		expect(inspections).toBe(4);
	});
	it("waits for another connection's lock from its first statement", () => {
		const driver = createNodeSqliteDriver({ path: disk(current) });
		try {
			expect(Number(driver.pragma("busy_timeout"))).toBe(5000);
		} finally {
			driver.close();
		}
	});
	it("still refuses an unsupported journal that another connection never stops writing", () => {
		const path = disk("CREATE TABLE events(id,data)");
		whileWriting(path, () => {
			const driver = createNodeSqliteDriver({ path });
			try {
				expect(() => new SqliteJournal(driver)).toThrow(
					"unsupported user_version 0 with 1 journal objects",
				);
			} finally {
				driver.close();
			}
		});
		const db = new DatabaseSync(path);
		try {
			expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(0);
			expect(
				db.prepare("SELECT name FROM sqlite_schema ORDER BY name").all(),
			).toEqual([{ name: "events" }, { name: "ticks" }]);
		} finally {
			db.close();
		}
	});
});

describe("opening a journal that another connection is creating", () => {
	function opened(
		path: string,
		during: Readonly<{ exec?: (sql: string) => void; read?: () => void }>,
	) {
		const driver = createNodeSqliteDriver({ path });
		return () =>
			new SqliteJournal({
				...driver,
				exec(sql) {
					during.exec?.(sql);
					driver.exec(sql);
				},
				prepare(sql) {
					const statement = driver.prepare(sql);
					return {
						...statement,
						get(...params) {
							const row = statement.get(...params);
							if (sql === "PRAGMA user_version") during.read?.();
							return row;
						},
					};
				},
			}).close();
	}
	it("reads one snapshot while the schema is committed", () => {
		const path = disk("PRAGMA journal_mode = WAL");
		const other = new DatabaseSync(path);
		let created = false;
		const open = opened(path, {
			read() {
				if (!created) other.exec(`BEGIN;${current}COMMIT;`);
				created = true;
			},
		});
		expect(open).not.toThrow();
		expect(created).toBe(true);
		other.close();
	});
	it("tries the journal mode again after another connection held the lock", () => {
		let locked = 0;
		const open = opened(join(directory(), "journal.sqlite"), {
			exec(sql) {
				if (sql.startsWith("PRAGMA journal_mode") && locked++ === 0)
					throw new Error("database is locked");
			},
		});
		expect(open).not.toThrow();
		expect(locked).toBe(2);
	});
	it("refuses a crashed writer's rollback journal and keeps its bytes", () => {
		const path = disk("PRAGMA page_size = 512; CREATE TABLE app_rows(data)");
		const writer = new DatabaseSync(path);
		writer.exec(
			"PRAGMA cache_size = 1; BEGIN IMMEDIATE; WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO app_rows SELECT randomblob(400) FROM n;",
		);
		const crashed = join(directory(), "journal.sqlite");
		for (const s of ["", "-journal"]) copyFileSync(path + s, crashed + s);
		writer.close();
		const before = fingerprint(crashed);
		const driver = createNodeSqliteDriver({ path: crashed });
		expect(() => driver.previewJournal?.()).toThrow(/rollback journal/);
		driver.close();
		expect(fingerprint(crashed)).toEqual(before);
	});
	it("does not take a live writer's rollback journal for a crash", () => {
		const path = disk("CREATE TABLE app_rows(data)");
		const writer = new DatabaseSync(path);
		writer.exec("BEGIN IMMEDIATE; INSERT INTO app_rows VALUES (1)");
		expect(existsSync(`${path}-journal`)).toBe(true);
		const driver = createNodeSqliteDriver({ path });
		expect(() => driver.previewJournal?.()).not.toThrow();
		driver.close();
		writer.close();
	});
});
