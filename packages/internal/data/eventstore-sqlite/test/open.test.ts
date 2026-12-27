import { createHash } from "node:crypto";
import { once } from "node:events";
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
import { Worker } from "node:worker_threads";
import { installSqliteProvider, sqliteProvider } from "@hobo/core/sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createMemoryNodeSqliteDriver,
	createNodeSqliteDriver,
	JOURNAL_SCHEMA_SQL,
	JournalFormatError,
	NATIVE_PRAGMAS,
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
function refusedAfterLockWait(path: string) {
	let now = 0;
	const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
	const pause = vi.spyOn(Atomics, "wait").mockImplementation(() => {
		now += NATIVE_PRAGMAS.busy_timeout;
		return "timed-out";
	});
	try {
		refused(path);
		expect(pause).toHaveBeenCalledOnce();
	} finally {
		pause.mockRestore();
		clock.mockRestore();
	}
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
async function heldByAnotherThread(
	path: string,
	begin: string,
	open: (release: () => void) => void,
): Promise<void> {
	const ready = new Int32Array(new SharedArrayBuffer(4));
	const worker = new Worker(
		`const { DatabaseSync } = require("node:sqlite");
		const { parentPort, workerData } = require("node:worker_threads");
		const db = new DatabaseSync(workerData.path);
		db.exec(workerData.begin);
		parentPort.postMessage("held");
		Atomics.wait(workerData.ready, 0, 0, 10000);
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
		db.exec("COMMIT");
		db.close();`,
		{ eval: true, workerData: { path, begin, ready } },
	);
	const exited = once(worker, "exit");
	function release() {
		Atomics.store(ready, 0, 1);
		Atomics.notify(ready, 0);
	}
	try {
		await once(worker, "message");
		open(release);
	} finally {
		release();
		await exited;
	}
}
const current = `${JOURNAL_SCHEMA_SQL} PRAGMA user_version=2;`;
const spilledChange =
	"PRAGMA cache_size=1; BEGIN IMMEDIATE; WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200) INSERT INTO app_rows SELECT zeroblob(4000) FROM n";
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
		writeFileSync(`${path}-journal`, "");
		refusedAfterLockWait(path);
	});
	it("leaves a closed WAL database without sidecars when a cold rollback journal remains", () => {
		const path = disk("PRAGMA journal_mode=WAL; CREATE TABLE app_rows(id)");
		expect(Object.keys(fingerprint(path))).toEqual([""]);
		for (const size of [0, 4096]) {
			writeFileSync(`${path}-journal`, new Uint8Array(size));
			refusedAfterLockWait(path);
		}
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
	it.each([
		["writes its first schema", "", `BEGIN IMMEDIATE; ${current}`, "-journal"],
		[
			"holds the lock WAL mode needs",
			"CREATE TABLE app_rows(id)",
			"BEGIN IMMEDIATE",
			undefined,
		],
		[
			"has spilled an uncommitted change into the file",
			"CREATE TABLE app_rows(id)",
			spilledChange,
			"-journal",
		],
	])(
		"opens a journal while another connection %s",
		async (_label, base, begin, sidecar) => {
			const path = disk(base);
			await heldByAnotherThread(path, begin, (release) => {
				expect(Object.keys(fingerprint(path))[1]).toBe(sidecar);
				release();
				const driver = createNodeSqliteDriver({ path });
				const journal = new SqliteJournal(driver);
				try {
					expect(String(driver.pragma("journal_mode"))).toBe("wal");
					expect(Number(driver.pragma("user_version"))).toBe(2);
					expect(journal.getStreamHead("absent")).toBeUndefined();
				} finally {
					journal.close();
				}
			});
		},
	);
	it("reads the version and the tables of a new journal from one snapshot", () => {
		const path = disk("PRAGMA journal_mode=WAL");
		const driver = createNodeSqliteDriver({ path });
		let created = false;
		const journal = new SqliteJournal({
			...driver,
			prepare(sql) {
				const statement = driver.prepare(sql);
				if (created || sql !== "PRAGMA user_version") return statement;
				created = true;
				return {
					...statement,
					get() {
						const row = statement.get();
						const other = new DatabaseSync(path);
						other.exec(`BEGIN; ${current} COMMIT;`);
						other.close();
						return row;
					},
				};
			},
		});
		try {
			expect(created).toBe(true);
			expect(Number(driver.pragma("user_version"))).toBe(2);
		} finally {
			journal.close();
		}
	});
	function crashedAfter(change: string) {
		const original = disk("CREATE TABLE app_rows(id)");
		const path = join(directory(), "journal.sqlite");
		const writer = new DatabaseSync(original);
		try {
			writer.exec(change);
			for (const s of ["", "-journal"]) copyFileSync(original + s, path + s);
		} finally {
			writer.close();
		}
		return path;
	}
	it("refuses a rollback journal that a crashed writer left, without replaying it", () => {
		refused(crashedAfter("BEGIN IMMEDIATE; INSERT INTO app_rows VALUES (1)"));
	}, 15_000);
	it("refuses a crashed writer's journal that needs replay without waiting for the lock timeout", () => {
		const path = crashedAfter(spilledChange);
		const pauses = vi.spyOn(Atomics, "wait");
		try {
			refused(path);
			expect(pauses).toHaveBeenCalledTimes(1);
		} finally {
			pauses.mockRestore();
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
