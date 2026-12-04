import { describe, expect, it } from "vitest";

import type {
	SqliteDriver,
	SqliteRow,
	SqliteStatement,
} from "../src/driver.js";
import {
	assertIntegrity,
	createMemoryNodeSqliteDriver,
	MigrationFailureError,
	migrateToCurrent,
	SCHEMA_VERSION,
} from "../src/index.js";

function stubDriver(
	responses: {
		get?: (sql: string) => SqliteRow | undefined;
		all?: (sql: string) => SqliteRow[];
		onExec?: (sql: string) => void;
	} = {},
): SqliteDriver {
	const statement = (sql: string): SqliteStatement => ({
		run: () => ({ changes: 0, lastInsertRowid: 0 }),
		get: () => responses.get?.(sql),
		all: () => responses.all?.(sql) ?? [],
	});
	return {
		kind: "test",
		exec: (sql) => responses.onExec?.(sql),
		prepare: statement,
		beginImmediate: () => undefined,
		commit: () => undefined,
		rollback: () => undefined,
		pragma: () => null,
		close: () => undefined,
	};
}

describe("assertIntegrity", () => {
	it("passes a healthy database", () => {
		const db = createMemoryNodeSqliteDriver();
		try {
			migrateToCurrent(db);
			expect(() => assertIntegrity(db)).not.toThrow();
		} finally {
			db.close();
		}
	});

	it("refuses when integrity_check reports anything but ok", () => {
		const db = stubDriver({
			get: (sql) =>
				sql.includes("integrity_check")
					? { integrity_check: "*** in database main *** page 3 is never used" }
					: undefined,
		});
		try {
			assertIntegrity(db);
			expect.unreachable("a corrupt database must be refused");
		} catch (error) {
			expect((error as { code?: string }).code).toBe("INTEGRITY_FAILURE");
			expect((error as Error).message).toContain("page 3 is never used");
		}
	});

	it("refuses when integrity_check returns no row at all", () => {
		const db = stubDriver({ get: () => undefined });
		expect(() => assertIntegrity(db)).toThrowError(/integrity_check failed/u);
	});

	it("refuses when foreign_key_check finds violations, and counts them", () => {
		const db = stubDriver({
			get: (sql) =>
				sql.includes("integrity_check") ? { integrity_check: "ok" } : undefined,
			all: (sql) =>
				sql.includes("foreign_key_check")
					? [{ table: "events" }, { table: "snapshots" }]
					: [],
		});
		try {
			assertIntegrity(db);
			expect.unreachable("dangling foreign keys must be refused");
		} catch (error) {
			expect((error as Error).message).toMatch(/found 2 violation\(s\)/u);
		}
	});

	it("runs the foreign key check even when integrity passes", () => {
		const seen: string[] = [];
		const db = stubDriver({
			get: (sql) => {
				seen.push(sql);
				return sql.includes("integrity_check")
					? { integrity_check: "ok" }
					: undefined;
			},
			all: (sql) => {
				seen.push(sql);
				return [];
			},
		});
		assertIntegrity(db);
		expect(seen.some((sql) => sql.includes("foreign_key_check"))).toBe(true);
	});
});

describe("migrateToCurrent — refusals", () => {
	it("fails closed on a store from a newer build", () => {
		const db = createMemoryNodeSqliteDriver();
		try {
			db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
			try {
				migrateToCurrent(db);
				expect.unreachable("a newer schema must not be downgraded");
			} catch (error) {
				expect((error as Error).message).toContain(String(SCHEMA_VERSION + 1));
				expect((error as Error).message).toContain(String(SCHEMA_VERSION));
			}
		} finally {
			db.close();
		}
	});

	it("wraps a schema-creation failure and rolls back", () => {
		let rolledBack = false;
		const db: SqliteDriver = {
			...stubDriver({ get: () => undefined }),
			exec: (sql) => {
				if (sql.includes("CREATE TABLE")) throw new Error("disk is full");
			},
			rollback: () => {
				rolledBack = true;
			},
		};
		try {
			migrateToCurrent(db);
			expect.unreachable("a failed schema creation must be reported");
		} catch (error) {
			expect(error).toBeInstanceOf(MigrationFailureError);
			expect((error as Error).message).toContain("disk is full");
			expect(rolledBack).toBe(true);
		}
	});

	it("reports a non-Error throw as a migration failure too", () => {
		const db: SqliteDriver = {
			...stubDriver({ get: () => undefined }),
			exec: (sql) => {
				if (sql.includes("CREATE TABLE")) throw "just a string";
			},
		};
		expect(() => migrateToCurrent(db)).toThrowError(/just a string/u);
	});

	it("refuses a store it cannot classify, reporting the underlying SQL failure", () => {
		const db = createMemoryNodeSqliteDriver();
		try {
			db.exec(
				"CREATE TABLE events (id TEXT, payload_codec TEXT, global_position INTEGER)",
			);
			expect(() => migrateToCurrent(db)).toThrowError(MigrationFailureError);
			expect(() => migrateToCurrent(db)).toThrowError(/no such column/u);
		} finally {
			db.close();
		}
	});
});
