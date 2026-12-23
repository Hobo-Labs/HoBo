import {
	closeSync,
	openSync,
	readdirSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { data } from "@hobo/bindles/wiring";
import { openSqlite } from "@hobo/core/sqlite";
import {
	createEventStoreMigrationJournal,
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
const SNAPSHOT_SUFFIX =
	/^\.snapshot-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

function removeSnapshots(path: string): void {
	const directory = dirname(path);
	const store = basename(path);
	for (const name of readdirSync(directory)) {
		if (
			name.startsWith(store) &&
			SNAPSHOT_SUFFIX.test(name.slice(store.length))
		) {
			rmSync(join(directory, name), { force: true });
		}
	}
}

function createPrivately(path: string): void {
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
	const path = join(realpathSync(dirname(storePath)), basename(storePath));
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
			snapshot: () => reporting(() => port.snapshot()),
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
					facts.some(
						(fact) =>
							fact.type === MIGRATION_EVENTS.SnapshotTaken ||
							fact.type === MIGRATION_EVENTS.PhaseApplied,
					);
				if (nextFacts.length === 0 && !replaced) break;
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
			removeSnapshots(path);
		} finally {
			port.close();
		}
	} finally {
		driver.close();
	}
}
