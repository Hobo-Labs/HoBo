import {
	chmodSync,
	closeSync,
	existsSync,
	openSync,
	realpathSync,
	rmSync,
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
import { executeDataMigration, MIGRATION_EVENTS } from "@hobo/trails";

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

function removeFinishedSnapshots(facts: readonly MigrationFact[]): void {
	if (!recorded(facts, MIGRATION_EVENTS.CutOver)) return;
	for (const fact of facts) {
		if (fact.type === MIGRATION_EVENTS.SnapshotTaken) {
			rmSync(String(fact.data.snapshotRef), { force: true });
		}
	}
}

function createPrivately(path: string): void {
	if (existsSync(path)) return;
	closeSync(openSync(path, "a", 0o600));
}

async function holdingStoreLock(
	path: string,
	migrate: () => Promise<void>,
): Promise<void> {
	const lockPath = `${path}.migrations-lock`;
	createPrivately(lockPath);
	const lock = openSqlite(lockPath);
	try {
		try {
			lock.exec("BEGIN EXCLUSIVE");
		} catch (cause) {
			throw new Error(
				`another hobo login --setup is migrating ${path}; rerun when it finishes`,
				{ cause },
			);
		}
		await migrate();
	} finally {
		lock.close();
	}
}

export async function migrateBetterAuthStore(storePath: string): Promise<void> {
	const path = existsSync(storePath)
		? realpathSync(storePath)
		: join(realpathSync(dirname(storePath)), basename(storePath));
	await holdingStoreLock(path, () => migrateLockedStore(path));
}

async function migrateLockedStore(path: string): Promise<void> {
	createPrivately(path);
	createPrivately(`${path}.migrations`);
	const driver = createNodeSqliteDriver({ path: `${path}.migrations` });
	try {
		const journal = createEventStoreMigrationJournal(
			new SqliteJournal(driver, {
				clock: { now: () => new Date().toISOString() },
			}),
			{
				tenant: "hobo-auth",
				actor: { kind: "service", id: "hobo.auth-store" },
			},
		);
		const port = createSqliteSchemaApplyPort({ path });
		const causes: string[] = [];
		const reporting = <T>(run: () => T): T => {
			try {
				return run();
			} catch (error) {
				causes.push(error instanceof Error ? error.message : String(error));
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
			const relational = planBetterAuthRelationalMigrations(BUNDLE_PLAN, {
				currentSchema: await readBetterAuthSqliteSchema(
					(sql) => port.verify(sql),
					BUNDLE_PLAN.config,
				),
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
				removeFinishedSnapshots(facts);
				generation += 1;
				plan = next;
				facts = nextFacts;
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
					`Better Auth store migration ${result.status}: ${[...causes, ...result.blockedReasons].join("; ")}${result.snapshot ? `; the store before this run is kept at ${result.snapshot.ref}` : ""}`,
				);
			}
			removeFinishedSnapshots(await journal.load(plan.migrationId));
		} finally {
			port.close();
		}
	} finally {
		driver.close();
	}
}
