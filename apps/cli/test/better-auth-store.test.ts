import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@hobo/core/sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AuthStoreLockError,
	authStoreCopies,
	holdingAuthStore,
	migrateBetterAuthStore,
} from "../src/better-auth-store.js";

let directory: string;
let path: string;

const run = (sql: string) => {
	const db = openSqlite(path);
	try {
		return db.prepare(sql).all();
	} finally {
		db.close();
	}
};

const migrate = () =>
	holdingAuthStore(path, () => migrateBetterAuthStore(path));

const inJournal = <T>(use: (db: ReturnType<typeof openSqlite>) => T): T => {
	const db = openSqlite(`${path}.migrations`);
	try {
		return use(db);
	} finally {
		db.close();
	}
};

const journaled = () =>
	inJournal((db) =>
		db
			.prepare(
				"SELECT type FROM events WHERE type LIKE '%CutOver' ORDER BY global_position",
			)
			.all()
			.map((row) => row.type),
	);

const forgetEverythingAfter = (type: string) =>
	inJournal((db) => {
		const applied = db
			.prepare(
				"SELECT stream_id AS stream, seq FROM events WHERE type LIKE '%' || ? ORDER BY global_position DESC LIMIT 1",
			)
			.all(type)[0];
		db.prepare("DELETE FROM events WHERE stream_id = ? AND seq > ?").run(
			applied?.stream,
			applied?.seq,
		);
		db.prepare("UPDATE streams SET revision = ? WHERE stream_id = ?").run(
			applied?.seq,
			applied?.stream,
		);
	});

const tables = () =>
	run("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(
		(row) => row.name,
	);

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "hobo-auth-store-"));
	path = join(directory, "better-auth.sqlite");
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("migrateBetterAuthStore", () => {
	it("creates the store once, keeps its rows and leaves no snapshot", async () => {
		await migrate();
		expect(tables()).toEqual(["account", "session", "user", "verification"]);
		run(
			`INSERT INTO "user" VALUES ('u1', 'Ada', 'ada@example.test', 1, NULL, '2026-01-01', '2026-01-01')`,
		);
		await migrate();
		expect(run(`SELECT "id" FROM "user"`)).toEqual([{ id: "u1" }]);
		expect(
			readdirSync(directory).filter((name) => name.includes(".snapshot-")),
		).toEqual([]);
	});

	it("migrates again after the store is deleted but its journal is kept", async () => {
		await migrate();
		for (const suffix of ["", "-wal", "-shm"]) {
			rmSync(`${path}${suffix}`, { force: true });
		}
		await migrate();
		expect(tables()).toEqual(["account", "session", "user", "verification"]);
	});

	it("migrates again when setup stopped after the expand and the store was deleted", async () => {
		await migrate();
		forgetEverythingAfter("PhaseApplied");
		for (const suffix of ["", "-wal", "-shm"]) {
			rmSync(`${path}${suffix}`, { force: true });
		}
		await migrate();
		expect(tables()).toEqual(["account", "session", "user", "verification"]);
	});

	it("finishes an interrupted later migration instead of settling for the first", async () => {
		await migrate();
		run(`DROP INDEX "session_userId_idx"`);
		await migrate();
		forgetEverythingAfter("PhaseApplied");
		await migrate();
		expect(journaled()).toEqual([
			expect.stringMatching(/CutOver$/u),
			expect.stringMatching(/CutOver$/u),
		]);
	});

	it("keeps an operator's own columns and indexes", async () => {
		await migrate();
		run(`ALTER TABLE "session" ADD COLUMN "activeOrganizationId" text`);
		run(`CREATE INDEX "operator_idx" ON "session" ("ipAddress")`);
		await migrate();
		expect(
			run("SELECT name FROM sqlite_master WHERE name = 'operator_idx'"),
		).toHaveLength(1);
	});

	it("shares its journal with a store reached through a link, and cleans up its own snapshots", async () => {
		await migrate();
		run(`DROP INDEX "session_userId_idx"`);
		const link = join(directory, "linked.sqlite");
		symlinkSync(path, link);
		await migrateBetterAuthStore(link);
		expect(
			readdirSync(directory).filter(
				(name) =>
					name.includes(".snapshot-") || name.startsWith("linked.sqlite."),
			),
		).toEqual([]);
	});

	it("keeps the snapshot of a stopped migration, privately, when the store is recreated", async () => {
		await migrate();
		run(`DROP INDEX "session_userId_idx"`);
		run(`CREATE TABLE "session_userId_idx" ("id" text)`);
		chmodSync(path, 0o644);
		await expect(migrate()).rejects.toThrow(/is kept at/u);
		const snapshots = () =>
			readdirSync(directory).filter((name) => name.includes(".snapshot-"));
		const [kept] = snapshots();
		expect(statSync(join(directory, String(kept))).mode & 0o777).toBe(0o600);
		for (const suffix of ["", "-wal", "-shm"]) {
			rmSync(`${path}${suffix}`, { force: true });
		}
		await migrate();
		expect(authStoreCopies(path)).toEqual([join(directory, String(kept))]);
		expect(snapshots()).toEqual([kept]);
	});

	it("takes a fresh snapshot when an earlier run stopped before the expand", async () => {
		await migrate();
		run(`DROP INDEX "session_userId_idx"`);
		await migrate();
		forgetEverythingAfter("SnapshotTaken");
		run(`DROP INDEX "session_userId_idx"`);
		await migrate();
		expect(
			inJournal((db) =>
				db
					.prepare("SELECT 1 FROM events WHERE type LIKE '%SnapshotTaken'")
					.all(),
			),
		).toHaveLength(3);
	});

	it("names the cause and the kept snapshot when the store is locked", async () => {
		await migrate();
		run(`DROP INDEX "session_userId_idx"`);
		const other = openSqlite(path);
		try {
			other.exec("BEGIN IMMEDIATE");
			await expect(migrate()).rejects.toThrow(/locked/u);
		} finally {
			other.close();
		}
		await migrate();
	});

	it("lets one setup migrate a store at a time", async () => {
		const results = await Promise.allSettled([migrate(), migrate()]);
		expect(results.map((result) => result.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		await migrate();
	});

	it("waits out another setup that only touched the lock", async () => {
		await migrate();
		const other = spawn(process.execPath, [
			"--no-warnings",
			"--input-type=module",
			"-e",
			`import { DatabaseSync } from "node:sqlite";
			const lock = new DatabaseSync(process.argv[1]);
			lock.exec("BEGIN");
			lock.prepare("SELECT * FROM sqlite_master").all();
			process.stdout.write("held");
			setTimeout(() => lock.close(), 150);`,
			`${path}.migrations-lock`,
		]);
		const ended = once(other, "exit");
		await once(other.stdout, "data");
		await migrate();
		await ended;
	});

	it("says what is wrong with a lock file it cannot use", async () => {
		writeFileSync(`${path}.migrations-lock`, "not a database".repeat(100));
		await expect(migrate()).rejects.toThrow(/cannot lock .*not a database/u);
	});

	it("reports a lock file it cannot open as a lock problem", async () => {
		mkdirSync(`${path}.migrations-lock`);
		const refused = migrate();
		await expect(refused).rejects.toThrow(AuthStoreLockError);
		await expect(refused).rejects.toThrow(/cannot lock .*migrations-lock/u);
	});

	it("blames the migration record, not the store, when it cannot open the record", async () => {
		await migrate();
		writeFileSync(`${path}.migrations-journal`, "left over");
		await expect(migrate()).rejects.toThrow(
			/cannot open .*\.migrations: .*The auth store was not changed/u,
		);
		for (const suffix of ["", "-journal", "-wal", "-shm"])
			rmSync(`${path}.migrations${suffix}`, { force: true });
		expect(await migrate()).toEqual([]);
	});

	it("locks the target of a link before the target exists", async () => {
		const link = join(directory, "linked.sqlite");
		symlinkSync(path, link);
		await holdingAuthStore(link, async () => {
			await expect(migrate()).rejects.toThrow(/another hobo login/u);
			await migrateBetterAuthStore(link);
		});
		expect(
			readdirSync(directory).filter((name) => name.startsWith("linked.")),
		).toEqual(["linked.sqlite"]);
	});

	it("reports every copy that failed attempts left behind", async () => {
		await migrate();
		run(`DROP INDEX "session_userId_idx"`);
		run(`CREATE TABLE "session_userId_idx" ("id" text)`);
		await expect(migrate()).rejects.toThrow(/is kept at/u);
		await expect(migrate()).rejects.toThrow(/is kept at/u);
		run(`DROP TABLE "session_userId_idx"`);
		const kept = await migrate();
		expect(kept).toHaveLength(2);
		expect(kept.every((file) => existsSync(file))).toBe(true);
	});

	it("deletes its snapshot after the store's directory moved", async () => {
		await migrate();
		run(`DROP INDEX "session_userId_idx"`);
		await migrate();
		forgetEverythingAfter("PhaseApplied");
		const snapshot = inJournal((db) =>
			db
				.prepare(
					"SELECT CAST(data AS TEXT) AS payload FROM events WHERE type LIKE '%SnapshotTaken' ORDER BY global_position DESC LIMIT 1",
				)
				.all()
				.map(
					(row) =>
						/better-auth\.sqlite\.snapshot-[0-9a-f-]+/u.exec(
							String(row.payload),
						)?.[0],
				),
		)[0];
		writeFileSync(join(directory, String(snapshot)), "");
		const moved = `${directory}-moved`;
		renameSync(directory, moved);
		directory = moved;
		path = join(moved, "better-auth.sqlite");
		await migrate();
		expect(authStoreCopies(path)).toEqual([]);
	});

	it("takes other users' access off an existing store and keeps the group's", async () => {
		await migrate();
		chmodSync(path, 0o664);
		await migrate();
		expect(statSync(path).mode & 0o777).toBe(0o660);
	});

	it("creates the store and its journal readable by their owner only", async () => {
		await migrate();
		for (const file of [path, `${path}.migrations`]) {
			expect(statSync(file).mode & 0o777).toBe(0o600);
		}
	});

	it("gives the group of a shared store access to its lock and journal", async () => {
		await migrate();
		chmodSync(path, 0o664);
		await migrate();
		for (const file of [`${path}.migrations`, `${path}.migrations-lock`])
			expect(statSync(file).mode & 0o777).toBe(0o660);
		chmodSync(path, 0o600);
		await migrate();
		for (const file of [`${path}.migrations`, `${path}.migrations-lock`])
			expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	it("accepts a store that already fits while another connection reads it", async () => {
		await migrate();
		for (const file of [`${path}.migrations`, `${path}.migrations-lock`])
			rmSync(file);
		run("PRAGMA journal_mode = WAL");
		const reader = openSqlite(path);
		try {
			reader.exec("BEGIN");
			reader.prepare('SELECT count(*) FROM "user"').all();
			const writer = openSqlite(path);
			writer.exec('CREATE TABLE "mine" ("id" text)');
			expect(await migrate()).toEqual([]);
			writer.close();
		} finally {
			reader.close();
		}
		expect(journaled()).toEqual([]);
	});

	it.each([
		["when nothing is missing", ""],
		["when an index is missing too", 'DROP INDEX "session_userId_idx"'],
	])(
		"names a column whose type does not fit and changes nothing, %s",
		async (_, missing) => {
			await migrate();
			const [user] = run("SELECT sql FROM sqlite_master WHERE name = 'user'");
			const changed = String(user?.sql).replace(
				/"emailVerified" integer/iu,
				'"emailVerified" BOOLEAN',
			);
			expect(changed).toContain("BOOLEAN");
			run('DROP TABLE "user"');
			run(changed);
			if (missing) run(missing);
			const schema = () => run("SELECT name, sql FROM sqlite_master");
			const before = schema();
			await expect(migrate()).rejects.toThrow(/user emailVerified/u);
			expect(schema()).toEqual(before);
			expect(authStoreCopies(path)).toEqual([]);
		},
	);

	it("refuses a store it cannot expand in place and leaves it unchanged", async () => {
		run(`CREATE TABLE "user" ("id" text primary key)`);
		await expect(migrate()).rejects.toThrow(/nullable primary key user\.id/u);
		expect(tables()).toEqual(["user"]);
	});
});
