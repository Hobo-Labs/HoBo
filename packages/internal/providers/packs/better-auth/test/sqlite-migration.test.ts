import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMemoryMigrationJournal,
	type InPlaceEvolveOptions,
	runInPlaceEvolve,
} from "@hobo/data-core";
import { createSqliteSchemaApplyPort } from "@hobo/data-sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildBetterAuthRelationalSchemaIr } from "../src/fixtures/better-auth-schema-ir.js";
import {
	planBetterAuthBundle,
	planBetterAuthRelationalMigrations,
	planBetterAuthSqliteMigration,
	readBetterAuthSqliteSchema,
} from "../src/index.js";

const SECRET_REF = "hobo-secret://camp-prod/auth/better-auth-signing-key";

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

let directory: string;
let port: ReturnType<typeof createSqliteSchemaApplyPort>;

const query = async (sql: string) => port.verify(sql);

const planFor = async (organizations: boolean, storeId = "store-1") =>
	planBetterAuthSqliteMigration(
		planBetterAuthRelationalMigrations(bundle(organizations), {
			currentSchema: await readBetterAuthSqliteSchema(
				query,
				bundle(organizations).config,
			),
		}),
		{ storeId },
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

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "hobo-better-auth-pack-"));
	port = createSqliteSchemaApplyPort({ path: join(directory, "auth.sqlite") });
});

afterEach(async () => {
	await port.close();
	rmSync(directory, { recursive: true, force: true });
});

describe("planBetterAuthSqliteMigration", () => {
	it.each([false, true])(
		"creates the whole schema through the gated engine and reads it back unchanged (organizations: %s)",
		async (organizations) => {
			const result = await evolve(organizations);
			expect(result.violations).toEqual([]);
			expect(result.status).toBe("completed");
			const stored = await readBetterAuthSqliteSchema(
				query,
				bundle(organizations).config,
			);
			const byName = <T extends { readonly name: string }>(
				items: readonly T[],
			) => [...items].sort((left, right) => (left.name < right.name ? -1 : 1));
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
			`insert into "user" values ('u1', 'Ada', 'ada@example.test', 1, null, '2026-01-01', '2026-01-01')`,
			`insert into "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId") values ('s1', '2027-01-01', 't1', '2026-01-01', '2026-01-01', 'u1')`,
		]);
		expect((await evolve(true)).status).toBe("completed");
		expect(
			await port.verify(
				`select "id", "userId", "activeOrganizationId" from "session"`,
			),
		).toEqual([{ id: "s1", userId: "u1", activeOrganizationId: null }]);
	});

	it("reports a missing index, reference, column and unique key as violations", async () => {
		const plan = await planFor(false);
		await port.applyPhase(
			"expand",
			plan.expand
				.filter((statement) => !statement.includes("account_userId_idx"))
				.map((statement) =>
					statement.startsWith('create table "session"')
						? statement
								.replace(/ references [^,)]+\("id"\) on delete cascade/u, "")
								.replace(', "userAgent" text', "")
								.replace(" unique", "")
						: statement,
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

	it("keys the migration on the store and the desired schema", async () => {
		const before = await planFor(false);
		expect((await planFor(false, "store-2")).migrationId).not.toBe(
			before.migrationId,
		);
		expect((await planFor(true)).migrationId).not.toBe(before.migrationId);
		await evolve(false);
		expect((await planFor(false)).migrationId).toBe(before.migrationId);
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
		const resumed = await evolve(false, { journal: interrupted });
		expect(resumed.status).toBe("completed");
		expect(resumed.phases.map((phase) => phase.phase)).toEqual([
			"expand",
			"backfill",
			"contract",
		]);
	});

	it.each([
		[
			"a missing cascading reference",
			`create table "session" ("id" text not null primary key, "userId" text not null)`,
			/missing cascading reference on session\.userId/u,
		],
		[
			"a partial index",
			`create table "verification" ("id" text not null primary key, "identifier" text not null); create index "verification_identifier_idx" on "verification" ("identifier") where "identifier" <> ''`,
			/partial or expression index verification_identifier_idx/u,
		],
		[
			"an expression in a declared index",
			`create table "verification" ("id" text not null primary key, "identifier" text not null); create index "verification_identifier_idx" on "verification" (lower("identifier"))`,
			/partial or expression index verification_identifier_idx/u,
		],
		[
			"an unrelated table under a declared name",
			`create table "session" ("sid" text primary key, "sess" text)`,
			/unrelated table named session/u,
		],
		[
			"a nullable primary key",
			`create table "user" ("id" text primary key)`,
			/nullable primary key user\.id/u,
		],
	])("refuses a store with %s before planning", async (_, ddl, message) => {
		await port.applyPhase("expand", [ddl]);
		await expect(planFor(false)).rejects.toThrow(message);
	});

	it("leaves columns, indexes and tables the pack does not declare alone", async () => {
		await evolve(true);
		await port.applyPhase("expand", [
			`alter table "user" add column "note" text`,
			`create index "by_email" on "user" (lower("email"))`,
			`create index "open_sessions" on "session" ("expiresAt") where "expiresAt" > 0`,
			`create unique index "one_session" on "session" ("userId")`,
			`create table "host_audit" ("id" integer primary key)`,
		]);
		for (const organizations of [true, false]) {
			expect((await planFor(organizations)).expand).toEqual([]);
			expect((await evolve(organizations)).status).toBe("completed");
		}
		expect(
			await port.verify(
				`select name from sqlite_master where name in ('by_email', 'open_sessions', 'host_audit') order by name`,
			),
		).toEqual([
			{ name: "by_email" },
			{ name: "host_audit" },
			{ name: "open_sessions" },
		]);
	});

	it("does not take a partial or wider unique index for a unique column", async () => {
		await port.applyPhase("expand", [
			`create table "user" ("id" text not null primary key, "name" text not null, "email" text not null, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null)`,
			`create unique index "partial_email" on "user" ("email") where "emailVerified" = 1`,
			`create unique index "wide_email" on "user" ("email", lower("name"))`,
		]);
		await expect(planFor(false)).rejects.toThrow(
			/refuses destructive step narrow-column on table user/u,
		);
	});

	it("accepts a separate unique index and a column default", async () => {
		const plan = await planFor(false);
		await port.applyPhase("expand", [
			...plan.expand.map((statement) =>
				statement
					.replace('"token" text not null unique', '"token" text not null')
					.replace(
						'"emailVerified" integer not null',
						'"emailVerified" integer default 0 not null',
					),
			),
			`create unique index "session_token_uidx" on "session" ("token")`,
		]);
		expect((await planFor(false)).expand).toEqual([]);
		expect(await port.verify(plan.verify.afterBackfill)).toEqual([]);
	});

	it("refuses a step SQLite cannot apply in place", () => {
		const plan = planBetterAuthRelationalMigrations(bundle(false));
		expect(() =>
			planBetterAuthSqliteMigration(
				{
					...plan,
					migrationPlan: {
						...plan.migrationPlan,
						steps: [
							{
								phase: "expand",
								kind: "widen-column",
								table: "user",
								column: "image",
								destructive: false,
							},
						],
					},
				},
				{ storeId: "store-1" },
			),
		).toThrow(
			/does not apply step widen-column on user\.image to SQLite in place/u,
		);
	});

	it("refuses a store whose column types the pack does not own", async () => {
		await port.applyPhase("expand", [
			`create table "verification" ("id" blob not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null)`,
		]);
		await expect(planFor(false)).rejects.toThrow(
			/refuses destructive step narrow-column on table verification/u,
		);
	});
});
