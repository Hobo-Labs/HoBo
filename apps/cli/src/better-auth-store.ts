import {
	chmodSync,
	chownSync,
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { data } from "@hobo/bindles/wiring";
import { openSqlite } from "@hobo/core/sqlite";
import {
	createEventStoreMigrationJournal,
	type MigrationFact,
	type SchemaApplyPort,
} from "@hobo/data-core";
import {
	createNodeSqliteDriver,
	SqliteJournal,
} from "@hobo/data-eventstore-sqlite";
import { createSqliteSchemaApplyPort } from "@hobo/data-sqlite";
import {
	planBetterAuthBundle,
	planBetterAuthRelationalMigrations,
	planBetterAuthSqliteMigration,
	readBetterAuthSqliteSchema,
} from "@hobo/packs-better-auth";
import {
	type DataMigrationResult,
	executeDataMigration,
	MIGRATION_EVENTS,
} from "@hobo/trails";
import { isJsonString } from "./json.js";

const LOCK_WAIT_MS = 1000;
const AUTH_STORE = data("auth_db", { paradigm: "relational" });
const SIGNING_SECRET_REF = "hobo-secret://owner/auth/signing-key";
const BUNDLE_PLAN = planBetterAuthBundle(
	{
		basePath: "/api/auth",
		secretRef: SIGNING_SECRET_REF,
		database: { profile: "data.relational/v1" },
		emailAndPassword: { enabled: true },
	},
	{
		relationalBindle: AUTH_STORE.name,
		httpBindle: "auth_api",
		signingSecretRef: SIGNING_SECRET_REF,
	},
);

function recorded(facts: readonly MigrationFact[], type: string): boolean {
	return facts.some((fact) => fact.type === type);
}

function removeFinishedSnapshots(
	path: string,
	facts: readonly MigrationFact[],
): void {
	if (!recorded(facts, MIGRATION_EVENTS.CutOver)) return;
	for (const fact of facts) {
		if (fact.type === MIGRATION_EVENTS.SnapshotTaken) {
			const name = basename(String(fact.data.snapshotRef));
			rmSync(join(dirname(path), name), { force: true });
		}
	}
}

function createPrivately(path: string): void {
	if (existsSync(path)) return;
	closeSync(openSync(path, "a", 0o600));
}

function shareLikeStore(file: string, store: string): void {
	createPrivately(file);
	const { gid, mode } = statSync(store);
	const shared = 0o600 | (mode & 0o060);
	for (const part of [file, `${file}-wal`, `${file}-shm`]) {
		const found = statSync(part, { throwIfNoEntry: false });
		if (found === undefined || found.uid !== process.getuid?.()) continue;
		try {
			if (found.gid !== gid) chownSync(part, -1, gid);
			if ((found.mode & 0o777) !== shared) chmodSync(part, shared);
		} catch {
			return;
		}
	}
}

export function keepPrivate(path: string): void {
	createPrivately(path);
	for (const file of [path, `${path}-wal`, `${path}-shm`]) {
		const found = statSync(file, { throwIfNoEntry: false });
		if (found?.uid === process.getuid?.() && found && found.mode & 0o007) {
			chmodSync(file, found.mode & 0o770);
		}
	}
}

export class AuthStoreLockError extends Error {}

class AuthStoreBusyError extends AuthStoreLockError {
	constructor(path: string, options: ErrorOptions) {
		super(
			`another hobo login --setup is using ${path}; rerun when it finishes`,
			options,
		);
	}
}

export class AuthStoreMigrationError extends Error {
	constructor(
		readonly copies: readonly string[],
		cause: unknown,
	) {
		super(reasonOf(cause), { cause });
	}
}

function reasonOf(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

function lockAuthStore(storePath: string): ReturnType<typeof openSqlite> {
	let target = storePath;
	let lock: ReturnType<typeof openSqlite> | undefined;
	try {
		const path = createdStore(storePath);
		target = `${path}.migrations-lock`;
		shareLikeStore(target, path);
		lock = openSqlite(target, { timeout: LOCK_WAIT_MS });
		lock.exec("BEGIN EXCLUSIVE");
		return lock;
	} catch (cause) {
		lock?.close();
		const reason = reasonOf(cause);
		throw /\b(?:locked|busy)\b/iu.test(reason)
			? new AuthStoreBusyError(storePath, { cause })
			: new AuthStoreLockError(`cannot lock ${target}: ${reason}`, { cause });
	}
}

export async function holdingAuthStore<T>(
	storePath: string,
	setUp: () => Promise<T>,
): Promise<T> {
	const lock = lockAuthStore(storePath);
	try {
		return await setUp();
	} finally {
		lock.close();
	}
}

function createdStore(storePath: string): string {
	createPrivately(storePath);
	return realpathSync(storePath);
}

function actualPath(storePath: string): string {
	return existsSync(storePath)
		? realpathSync(storePath)
		: join(realpathSync(dirname(storePath)), basename(storePath));
}

export function authStoreCopies(storePath: string): readonly string[] {
	const directory = dirname(storePath);
	try {
		const path = actualPath(storePath);
		const prefix = `${basename(path)}.snapshot-`;
		return readdirSync(dirname(path))
			.filter((name) => name.startsWith(prefix))
			.map((name) => join(dirname(path), name))
			.sort();
	} catch {
		return [
			`${join(directory, basename(storePath))}.snapshot-* (cannot list this directory; check it yourself)`,
		];
	}
}

export async function migrateBetterAuthStore(
	storePath: string,
): Promise<readonly string[]> {
	const path = createdStore(storePath);
	try {
		await applyStoreMigration(path);
	} catch (error) {
		throw new AuthStoreMigrationError(authStoreCopies(path), error);
	}
	return authStoreCopies(path);
}

function named(violations: DataMigrationResult["violations"]): string[] {
	return violations.map((violation) =>
		Object.values(violation).filter(isJsonString).join(" "),
	);
}

function openMigrationRecord(file: string) {
	let driver: ReturnType<typeof createNodeSqliteDriver> | undefined;
	try {
		driver = createNodeSqliteDriver({ path: file });
		const events = new SqliteJournal(driver, {
			clock: { now: () => new Date().toISOString() },
		});
		return { driver, events };
	} catch (cause) {
		driver?.close();
		throw new Error(
			`cannot open ${file}: ${reasonOf(cause)} The auth store was not changed. That file only records its migrations: move it and any -journal, -wal and -shm file beside it away, and setup starts a new record`,
			{ cause },
		);
	}
}

async function applyStoreMigration(path: string): Promise<void> {
	keepPrivate(path);
	shareLikeStore(`${path}.migrations`, path);
	const { driver, events } = openMigrationRecord(`${path}.migrations`);
	try {
		const journal = createEventStoreMigrationJournal(events, {
			tenant: "hobo-auth",
			actor: { kind: "service", id: "hobo.auth-store" },
		});
		const port = createSqliteSchemaApplyPort({ path });
		const causes: string[] = [];
		const reporting = <T>(run: () => T): T => {
			try {
				return run();
			} catch (error) {
				causes.push(reasonOf(error));
				throw error;
			}
		};
		const reportingPort: SchemaApplyPort = {
			snapshot: () =>
				reporting(() => {
					const snapshot = port.snapshot();
					chmodSync(snapshot.ref, 0o600);
					return snapshot;
				}),
			applyPhase: (phase, statements) =>
				reporting(() => port.applyPhase(phase, statements)),
			verify: (sql) => reporting(() => port.verify(sql)),
			restore: (ref) => reporting(() => port.restore(ref)),
		};
		try {
			port.verify("PRAGMA busy_timeout = 1000");
			const currentSchema = await readBetterAuthSqliteSchema(
				(sql) => port.verify(sql),
				BUNDLE_PLAN.config,
			);
			const relational = planBetterAuthRelationalMigrations(BUNDLE_PLAN, {
				currentSchema,
			});
			const planGeneration = (generation: number) =>
				planBetterAuthSqliteMigration(relational, {
					storeId: `${AUTH_STORE.name}#${generation}`,
				});
			let generation = 1;
			let plan = planGeneration(generation);
			let facts = await journal.load(plan.migrationId);
			for (;;) {
				const next = planGeneration(generation + 1);
				const nextFacts = await journal.load(next.migrationId);
				const replaced =
					plan.expand.length > 0 &&
					(recorded(facts, MIGRATION_EVENTS.SnapshotTaken) ||
						recorded(facts, MIGRATION_EVENTS.PhaseApplied));
				if (nextFacts.length === 0 && !replaced) break;
				removeFinishedSnapshots(path, facts);
				generation += 1;
				plan = next;
				facts = nextFacts;
			}
			const settled =
				plan.expand.length === 0 &&
				(facts.length === 0 || recorded(facts, MIGRATION_EVENTS.CutOver));
			const present = new Set(
				currentSchema.tables.flatMap((table) =>
					table.columns.map((column) => `${table.name}.${column.name}`),
				),
			);
			const unfit = port
				.verify(plan.verify.afterBackfill)
				.filter(
					(row) =>
						settled ||
						(row.kind === "column" &&
							present.has(`${row.tableName}.${row.name}`)),
				);
			if (unfit.length > 0)
				throw new Error(
					`this store does not fit Better Auth, and setup did not change it: ${named(unfit).join("; ")}`,
				);
			if (settled) {
				removeFinishedSnapshots(path, facts);
				return;
			}
			const result = await executeDataMigration({
				port: reportingPort,
				plan,
				journal,
				compatGate: () => ({
					gateId: "better-auth-expand-only",
					consumersOnSourceSchema: [],
					verifiedAt: new Date().toISOString(),
				}),
			});
			if (result.status !== "completed") {
				throw new Error(
					`Better Auth store migration ${result.status}: ${[...causes, ...result.blockedReasons, ...named(result.violations)].join("; ")}${result.snapshot ? `; the store before this run is kept at ${result.snapshot.ref}` : ""}`,
				);
			}
			removeFinishedSnapshots(path, await journal.load(plan.migrationId));
		} finally {
			port.close();
		}
	} finally {
		driver.close();
	}
}
