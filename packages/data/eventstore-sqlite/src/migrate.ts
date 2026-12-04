import { EventStoreError, UnsupportedSchemaVersionError } from "@hobo/core";
import { asNumber, type SqliteDriver } from "./driver.js";
import { SCHEMA_SQL, SCHEMA_VERSION } from "./schema.js";

export interface MigrationReport {
	readonly fromVersion: number;
	readonly toVersion: number;
	readonly alreadyCurrent: boolean;
}

export class MigrationFailureError extends EventStoreError {
	constructor(message: string) {
		super("MIGRATION_FAILURE", message);
		this.name = "MigrationFailureError";
	}
}

function userVersion(db: SqliteDriver): number {
	const row = db.prepare("PRAGMA user_version").get();
	if (!row) return 0;
	const key = Object.keys(row)[0] ?? "user_version";
	return asNumber(row[key], "user_version");
}

function hasStreams(db: SqliteDriver): boolean {
	return (
		db
			.prepare(
				`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'streams'`,
			)
			.get() !== undefined
	);
}

export function migrateToCurrent(db: SqliteDriver): MigrationReport {
	const version = userVersion(db);
	if (version > SCHEMA_VERSION) {
		throw new UnsupportedSchemaVersionError(version, SCHEMA_VERSION);
	}
	if (version === SCHEMA_VERSION && hasStreams(db)) {
		return {
			fromVersion: version,
			toVersion: SCHEMA_VERSION,
			alreadyCurrent: true,
		};
	}
	db.beginImmediate();
	try {
		db.exec(SCHEMA_SQL);
		db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
		db.commit();
	} catch (error) {
		db.rollback();
		throw new MigrationFailureError(
			error instanceof Error ? error.message : String(error),
		);
	}
	return {
		fromVersion: version,
		toVersion: SCHEMA_VERSION,
		alreadyCurrent: false,
	};
}

export function assertIntegrity(db: SqliteDriver): void {
	const integrity = db.prepare("PRAGMA integrity_check").get();
	const integrityValue = integrity
		? String(Object.values(integrity)[0] ?? "")
		: "";
	if (integrityValue !== "ok") {
		throw new EventStoreError(
			"INTEGRITY_FAILURE",
			`PRAGMA integrity_check failed: ${integrityValue}`,
		);
	}
	const fk = db.prepare("PRAGMA foreign_key_check").all();
	if (fk.length > 0) {
		throw new EventStoreError(
			"INTEGRITY_FAILURE",
			`PRAGMA foreign_key_check found ${fk.length} violation(s)`,
		);
	}
}
