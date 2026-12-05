import { UnsupportedSchemaVersionError } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { assertIntegrity, migrateToCurrent } from "../src/migrate.js";
import { createMemoryNodeSqliteDriver } from "../src/node-driver.js";
import { SCHEMA_VERSION } from "../src/schema.js";

function db() {
	return createMemoryNodeSqliteDriver();
}

function userVersion(driver: ReturnType<typeof db>): number {
	const row = driver.prepare("PRAGMA user_version").get();
	return Number(Object.values(row ?? {})[0] ?? 0);
}

function tableNames(driver: ReturnType<typeof db>): readonly string[] {
	return driver
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
		.all()
		.map((row) => String(row.name));
}

function withStream(driver: ReturnType<typeof db>) {
	migrateToCurrent(driver);
	driver
		.prepare(
			"INSERT INTO streams (stream_id, revision, created_at, updated_at) VALUES (?, 0, ?, ?)",
		)
		.run("orders-1", "2026-08-20T00:00:00.000Z", "2026-08-20T00:00:00.000Z");
	return driver;
}

describe("a fresh store", () => {
	it("builds the current schema", () => {
		const driver = db();
		const report = migrateToCurrent(driver);
		expect(report.fromVersion).toBe(0);
		expect(report.toVersion).toBe(SCHEMA_VERSION);
		expect(tableNames(driver)).toContain("streams");
	});

	it("stamps the pragma so the next open is a no-op", () => {
		const driver = db();
		migrateToCurrent(driver);
		expect(userVersion(driver)).toBe(SCHEMA_VERSION);
	});

	it("does not claim to be already current", () => {
		expect(migrateToCurrent(db()).alreadyCurrent).toBe(false);
	});
});

describe("an already-current store", () => {
	it("does nothing on a second open", () => {
		const driver = db();
		migrateToCurrent(driver);
		const second = migrateToCurrent(driver);
		expect(second.alreadyCurrent).toBe(true);
	});

	it("repairs a current store whose pragma lagged, reporting it as a migration", () => {
		const driver = db();
		migrateToCurrent(driver);
		driver.exec("PRAGMA user_version = 0");
		const report = migrateToCurrent(driver);
		expect(report.alreadyCurrent).toBe(false);
		expect(userVersion(driver)).toBe(SCHEMA_VERSION);
	});

	it("does not lose data when it re-runs the schema over existing tables", () => {
		const driver = withStream(db());
		driver.exec("PRAGMA user_version = 0");
		migrateToCurrent(driver);
		expect(driver.prepare("SELECT stream_id FROM streams").all()).toHaveLength(
			1,
		);
	});

	it("repairs the lagging pragma rather than leaving it", () => {
		const driver = db();
		migrateToCurrent(driver);
		driver.exec("PRAGMA user_version = 0");
		migrateToCurrent(driver);
		expect(userVersion(driver)).toBe(SCHEMA_VERSION);
	});
});

describe("a store from a newer build", () => {
	it("fails closed", () => {
		const driver = db();
		migrateToCurrent(driver);
		driver.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
		expect(() => migrateToCurrent(driver)).toThrow(
			UnsupportedSchemaVersionError,
		);
	});

	it("names both versions so the operator knows what to install", () => {
		const driver = db();
		migrateToCurrent(driver);
		driver.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5}`);
		try {
			migrateToCurrent(driver);
			expect.unreachable("should have refused");
		} catch (error) {
			expect(String(error)).toContain(String(SCHEMA_VERSION + 5));
		}
	});

	it("leaves the store untouched when it refuses", () => {
		const driver = db();
		migrateToCurrent(driver);
		const before = [...tableNames(driver)].sort();
		driver.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
		expect(() => migrateToCurrent(driver)).toThrow();
		expect([...tableNames(driver)].sort()).toEqual(before);
	});
});

describe("checking integrity", () => {
	it("passes a healthy store", () => {
		const driver = db();
		migrateToCurrent(driver);
		expect(() => assertIntegrity(driver)).not.toThrow();
	});

	it("passes a store with real data in it", () => {
		const driver = withStream(db());
		expect(() => assertIntegrity(driver)).not.toThrow();
	});
});
