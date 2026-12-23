import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@hobo/core/sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrateBetterAuthStore } from "../src/better-auth-store.js";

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

const migrate = () => migrateBetterAuthStore(path);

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

	it("creates the store and its journal readable by their owner only", async () => {
		await migrate();
		for (const file of [path, `${path}.migrations`]) {
			expect(statSync(file).mode & 0o777).toBe(0o600);
		}
	});

	it("refuses a store it cannot expand in place and leaves it unchanged", async () => {
		run(`CREATE TABLE "user" ("id" text primary key)`);
		await expect(migrate()).rejects.toThrow(/nullable primary key user\.id/u);
		expect(tables()).toEqual(["user"]);
	});
});
