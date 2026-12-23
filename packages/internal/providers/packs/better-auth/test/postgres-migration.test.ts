import { randomUUID } from "node:crypto";
import {
	createMemoryMigrationJournal,
	type InPlaceEvolveOptions,
	runInPlaceEvolve,
	type SchemaApplyPort,
} from "@hobo/data-core";
import {
	createPgExecutor,
	createPostgresEngine,
	type PostgresEngine,
	quoteIdentifier,
} from "@hobo/data-postgres";
import pg from "pg";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";
import { buildBetterAuthRelationalSchemaIr } from "../src/fixtures/better-auth-schema-ir.js";
import {
	planBetterAuthBundle,
	planBetterAuthPostgresMigration,
	planBetterAuthRelationalMigrations,
	readBetterAuthPostgresSchema,
} from "../src/index.js";

const LIVE_URL = process.env.HOBO_TEST_POSTGRES_URL;
const SECRET_REF = "hobo-secret://camp-prod/auth/better-auth-signing-key";
const TABLES = [
	"user",
	"session",
	"account",
	"verification",
	"organization",
	"member",
	"invitation",
];

const bundle = (organizations: boolean) =>
	planBetterAuthBundle(
		{
			basePath: "/api/auth",
			secretRef: SECRET_REF,
			database: { profile: "data.relational/v1" },
			organizations: { enabled: organizations },
		},
		{
			relationalBindle: "auth_db",
			httpBindle: "auth_api",
			signingSecretRef: SECRET_REF,
		},
	);

describe("planBetterAuthPostgresMigration without a server", () => {
	const plan = planBetterAuthPostgresMigration(
		planBetterAuthRelationalMigrations(bundle(true)),
		{ storeId: "store-1" },
	);

	it("adds every reference after the tables it joins exist", () => {
		const first = plan.expand.findIndex((sql) => sql.includes("foreign key"));
		expect(plan.expand.slice(first)).toEqual(
			expect.arrayContaining([
				`alter table "session" add foreign key ("userId") references "user" ("id") on delete cascade`,
				`alter table "invitation" add foreign key ("organizationId") references "organization" ("id") on delete cascade`,
			]),
		);
		expect(plan.expand.slice(first)).toHaveLength(6);
		expect(
			plan.expand.slice(first).every((sql) => sql.includes("foreign key")),
		).toBe(true);
	});

	it("uses PostgreSQL's own types", () => {
		expect(
			plan.expand.find((sql) => sql.startsWith('create table "user"')),
		).toMatch(
			/"emailVerified" boolean not null.*"createdAt" timestamp with time zone not null/u,
		);
	});
});

describe.skipIf(!LIVE_URL)("planBetterAuthPostgresMigration — live", () => {
	let pool: pg.Pool;
	let namespace: string;
	let port: SchemaApplyPort;
	let engine: PostgresEngine;

	const open = (schemaTables: readonly string[]) => {
		engine = createPostgresEngine({
			executor: createPgExecutor(pool),
			namespace,
			schemaTables,
			ephemeral: true,
		});
		if (engine.schema === undefined) throw new Error("no schema port");
		return engine.schema;
	};

	const query = async (sql: string) => port.verify(sql);

	const planFor = async (organizations: boolean) =>
		planBetterAuthPostgresMigration(
			planBetterAuthRelationalMigrations(bundle(organizations), {
				currentSchema: await readBetterAuthPostgresSchema(
					query,
					bundle(organizations).config,
				),
			}),
			{ storeId: namespace },
		);

	const evolve = async (
		organizations: boolean,
		options: Pick<InPlaceEvolveOptions, "journal"> = {},
	) =>
		runInPlaceEvolve({
			port,
			plan: await planFor(organizations),
			compatGate: () => ({
				gateId: "better-auth",
				consumersOnSourceSchema: [],
				verifiedAt: new Date().toISOString(),
			}),
			...options,
		});

	beforeAll(() => {
		pool = new pg.Pool({ connectionString: LIVE_URL, max: 4 });
	});

	afterAll(() => pool?.end());

	beforeEach(() => {
		namespace = `hobo_auth_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
		port = open(TABLES);
	});

	afterEach(async () => {
		await engine.close();
		await pool.query(
			`DROP SCHEMA IF EXISTS ${quoteIdentifier(namespace)} CASCADE`,
		);
	});

	it.each([false, true])(
		"creates the whole schema through the gated engine and reads it back unchanged (organizations: %s)",
		async (organizations) => {
			const result = await evolve(organizations);
			expect(result.violations).toEqual([]);
			expect(result.status).toBe("completed");
			const byName = <T extends { readonly name: string }>(
				items: readonly T[],
			) => [...items].sort((left, right) => (left.name < right.name ? -1 : 1));
			const stored = await readBetterAuthPostgresSchema(
				query,
				bundle(organizations).config,
			);
			expect(stored.tables).toEqual(
				byName(
					buildBetterAuthRelationalSchemaIr({
						organizations: { enabled: organizations },
					}).tables,
				).map((table) => ({
					...table,
					columns: byName(table.columns),
					indexes: byName(table.indexes),
				})),
			);
			expect((await planFor(organizations)).expand).toEqual([]);
		},
	);

	it("adds organizations to a populated store without touching its rows", async () => {
		await evolve(false);
		await port.applyPhase("backfill", [
			`insert into "user" values ('u1', 'Ada', 'ada@example.test', true, null, now(), now())`,
			`insert into "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId") values ('s1', now(), 't1', now(), now(), 'u1')`,
		]);
		expect((await evolve(true)).status).toBe("completed");
		const sessions = `select "id", "userId", "activeOrganizationId" from "session"`;
		expect(await port.verify(sessions)).toEqual([
			{ id: "s1", userId: "u1", activeOrganizationId: null },
		]);
		await port.applyPhase("backfill", [`delete from "user"`]);
		expect(await port.verify(sessions)).toEqual([]);
	});

	it("reports a missing index, reference, column and unique key as violations", async () => {
		const plan = await planFor(false);
		await port.applyPhase(
			"expand",
			plan.expand
				.filter(
					(sql) =>
						!sql.includes("account_userId_idx") &&
						!sql.startsWith('alter table "session"'),
				)
				.map((sql) =>
					sql.startsWith('create table "session"')
						? sql.replace(', "userAgent" text', "").replace(" unique", "")
						: sql,
				),
		);
		const violations = await port.verify(plan.verify.afterBackfill);
		expect(violations.map((row) => `${row.kind}:${row.name}`).sort()).toEqual([
			"column:token",
			"column:userAgent",
			"index:account_userId_idx",
			"reference:userId",
		]);
	});

	it("finishes a run that stopped after its statements committed", async () => {
		const journal = createMemoryMigrationJournal();
		let crash = true;
		const interrupted: typeof journal = {
			load: (id) => journal.load(id),
			append: (id, fact, count) => {
				if (crash && fact.type === "migration.PhaseApplied") {
					throw new Error("process stopped");
				}
				return journal.append(id, fact, count);
			},
		};
		await expect(evolve(false, { journal: interrupted })).rejects.toThrow(
			"process stopped",
		);
		crash = false;
		expect((await evolve(false, { journal: interrupted })).status).toBe(
			"completed",
		);
	});

	it.each([
		[
			"a missing reference",
			[
				`create table "session" ("id" text primary key, "userId" text not null)`,
			],
			/missing cascading reference on session\.userId/u,
		],
		[
			"a reference that does not cascade",
			[
				`create table "user" ("id" text primary key)`,
				`create table "session" ("id" text primary key, "userId" text not null references "user" ("id"))`,
			],
			/missing cascading reference on session\.userId/u,
		],
		[
			"a partial index",
			[
				`create table "verification" ("id" text primary key, "identifier" text not null)`,
				`create index "verification_identifier_idx" on "verification" ("identifier") where "identifier" <> ''`,
			],
			/partial or expression index verification_identifier_idx/u,
		],
		[
			"an expression in a declared index",
			[
				`create table "verification" ("id" text primary key, "identifier" text not null)`,
				`create index "verification_identifier_idx" on "verification" (lower("identifier"))`,
			],
			/partial or expression index verification_identifier_idx/u,
		],
		[
			"an unrelated table under a declared name",
			[`create table "session" ("sid" text primary key, "sess" json)`],
			/unrelated table named session/u,
		],
		[
			"a column type the pack does not own",
			[`create table "verification" ("id" uuid primary key)`],
			/refuses destructive step/u,
		],
	])("refuses a store with %s before planning", async (_, ddl, message) => {
		await port.applyPhase("expand", ddl);
		await expect(planFor(false)).rejects.toThrow(message);
	});

	it("leaves columns, indexes and tables the pack does not declare alone", async () => {
		await evolve(true);
		await port.applyPhase("expand", [
			`alter table "user" add column "note" varchar(20)`,
			`create index "by_email" on "user" (lower("email"))`,
			`create unique index "covering" on "user" ("email") include ("name")`,
			`create unique index "one_session" on "session" ("userId")`,
			`create table "host_audit" ("id" integer primary key)`,
		]);
		for (const organizations of [true, false]) {
			expect((await planFor(organizations)).expand).toEqual([]);
			expect((await evolve(organizations)).status).toBe("completed");
		}
		expect(
			await port.verify(
				`select to_regclass('host_audit') is not null as kept, exists (select 1 from information_schema.columns where table_schema = current_schema() and column_name = 'note') as noted`,
			),
		).toEqual([{ kept: true, noted: true }]);
	});

	it("migrates a store whose host tables reference it once they are listed", async () => {
		await evolve(false);
		await port.applyPhase("expand", [
			`create table "host_audit" ("id" integer primary key, "userId" text references "user" ("id"))`,
		]);
		await expect(evolve(true)).rejects.toThrow(/from host_audit to user/u);
		port = open([...TABLES, "host_audit"]);
		expect((await evolve(true)).status).toBe("completed");
	});

	it("reads only the store's own schema", async () => {
		await evolve(false);
		const other = `${namespace}_b`;
		await pool.query(`CREATE SCHEMA ${quoteIdentifier(other)}`);
		try {
			await pool.query(
				`CREATE TABLE ${quoteIdentifier(other)}.organization ("id" integer)`,
			);
			expect((await evolve(true)).status).toBe("completed");
		} finally {
			await pool.query(`DROP SCHEMA ${quoteIdentifier(other)} CASCADE`);
		}
	});
});
