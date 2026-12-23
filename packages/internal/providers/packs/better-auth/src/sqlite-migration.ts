import { createHash } from "node:crypto";
import {
	parseSchemaIr,
	SCHEMA_IR_CONTRACT,
	type SchemaColumn,
	type SchemaIr,
	type SchemaTable,
} from "@hobo/core";
import type { InPlaceEvolvePlan, JsonObject } from "@hobo/data-core";
import { isJsonString } from "@hobo/identity-auth-adapter-contract/json";
import { BetterAuthBundlePlanError } from "./errors.js";
import {
	BETTER_AUTH_FOREIGN_KEYS,
	buildBetterAuthRelationalSchemaIr,
} from "./fixtures/better-auth-schema-ir.js";
import type { BetterAuthRelationalMigrationPlan } from "./migrations.js";

const SQLITE_TYPE_BY_CANONICAL: ReadonlyMap<string, string> = new Map([
	["text", "text"],
	["boolean", "integer"],
	["timestamp with time zone", "date"],
]);

const CANONICAL_TYPE_BY_SQLITE: ReadonlyMap<string, string> = new Map(
	[...SQLITE_TYPE_BY_CANONICAL].map(([canonical, sqlite]) => [
		sqlite,
		canonical,
	]),
);

const PACK_TABLES = buildBetterAuthRelationalSchemaIr({
	organizations: { enabled: true },
}).tables.map((table) => table.name);

const OWNED = PACK_TABLES.map(literal).join(", ");

const INDEX_COLUMNS =
	"(SELECT group_concat(i.name) FROM pragma_index_info(l.name) i)";

const COLUMNS_QUERY = `SELECT m.name AS tableName, c.name AS columnName, lower(c.type) AS type, c."notnull" AS required, c.pk AS primaryKey, EXISTS (SELECT 1 FROM pragma_index_list(m.name) l WHERE l."unique" = 1 AND ${INDEX_COLUMNS} = c.name) AS uniqueColumn FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' AND m.name IN (${OWNED}) ORDER BY m.name, c.cid`;

const INDEXES_QUERY = `SELECT m.name AS tableName, l.name AS indexName, l."unique" AS uniqueIndex, i.name AS columnName FROM sqlite_master m JOIN pragma_index_list(m.name) l JOIN pragma_index_info(l.name) i WHERE m.type = 'table' AND l.origin = 'c' AND m.name IN (${OWNED}) AND NOT (l."unique" = 1 AND (SELECT count(*) FROM pragma_index_info(l.name)) = 1) ORDER BY m.name, l.name, i.seqno`;

const UNSUPPORTED_QUERY = [
	`WITH expected_reference(tbl, col, parent) AS (VALUES ${rows(BETTER_AUTH_FOREIGN_KEYS.map((key) => [key.table, key.column, key.references]))})`,
	`SELECT 'missing cascading reference on ' || e.tbl || '.' || e.col AS problem FROM expected_reference e JOIN pragma_table_info(e.tbl) c ON c.name = e.col WHERE NOT ${referenceExists("e")}`,
	`UNION ALL SELECT 'partial or expression index ' || l.name FROM sqlite_master m JOIN pragma_index_list(m.name) l WHERE m.type = 'table' AND m.name IN (${OWNED}) AND (l.partial = 1 OR EXISTS (SELECT 1 FROM pragma_index_info(l.name) i WHERE i.name IS NULL))`,
	`UNION ALL SELECT 'nullable primary key ' || m.name || '.' || c.name FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' AND m.name IN (${OWNED}) AND c.pk > 0 AND c."notnull" = 0`,
].join(" ");

function referenceExists(row: string): string {
	return `EXISTS (SELECT 1 FROM pragma_foreign_key_list(${row}.tbl) f WHERE f."from" = ${row}.col AND f."table" = ${row}.parent AND f."to" = 'id' AND f.on_delete = 'CASCADE')`;
}

function identifier(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

function literal(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function refuse(message: string): never {
	throw new BetterAuthBundlePlanError(
		"BETTER_AUTH_BUNDLE_PORT_INVALID",
		message,
		"move the store to a schema this pack can expand in place; SQLite cannot make this change without rebuilding the table",
	);
}

function sqliteType(table: string, column: SchemaColumn): string {
	return (
		SQLITE_TYPE_BY_CANONICAL.get(column.type) ??
		refuse(
			`column ${table}.${column.name} has type ${column.type}, which has no SQLite mapping`,
		)
	);
}

function columnDefinition(table: string, column: SchemaColumn): string {
	const reference = BETTER_AUTH_FOREIGN_KEYS.find(
		(key) => key.table === table && key.column === column.name,
	);
	return [
		identifier(column.name),
		sqliteType(table, column),
		...(column.nullable ? [] : ["not null"]),
		...(column.primaryKey ? ["primary key"] : []),
		...(column.unique && !column.primaryKey ? ["unique"] : []),
		...(reference === undefined
			? []
			: [
					`references ${identifier(reference.references)} ("id") on delete cascade`,
				]),
	].join(" ");
}

function desiredTable(schema: SchemaIr, name: string): SchemaTable {
	return (
		schema.tables.find((table) => table.name === name) ??
		refuse(`migration step names unknown table ${name}`)
	);
}

function expandStatements(plan: BetterAuthRelationalMigrationPlan): string[] {
	return plan.migrationPlan.steps.map((step) => {
		const table = desiredTable(plan.desiredSchema, step.table);
		if (step.kind === "create-table") {
			return `create table ${identifier(table.name)} (${table.columns
				.map((column) => columnDefinition(table.name, column))
				.join(", ")})`;
		}
		if (step.kind === "add-index") {
			const index = table.indexes.find((entry) => entry.name === step.index);
			if (index !== undefined) {
				return `create ${index.unique ? "unique " : ""}index ${identifier(index.name)} on ${identifier(table.name)} (${index.columns.map(identifier).join(", ")})`;
			}
		}
		if (step.kind === "add-column") {
			const column = table.columns.find((entry) => entry.name === step.column);
			if (column?.nullable && !column.unique) {
				return `alter table ${identifier(table.name)} add column ${columnDefinition(table.name, column)}`;
			}
		}
		return refuse(
			`SQLite cannot apply step ${step.kind} on ${step.table}.${step.column ?? step.index ?? ""} in place`,
		);
	});
}

function rows(entries: readonly (readonly (string | number)[])[]): string {
	return entries
		.map(
			(entry) =>
				`(${entry
					.map((value) =>
						isJsonString(value) ? literal(value) : String(value),
					)
					.join(", ")})`,
		)
		.join(", ");
}

function violationsQuery(schema: SchemaIr): string {
	const columns = schema.tables.flatMap((table) =>
		table.columns.map((column) => [
			table.name,
			column.name,
			sqliteType(table.name, column),
			column.nullable ? 0 : 1,
			column.primaryKey ? 1 : 0,
			column.unique ? 1 : 0,
		]),
	);
	const indexes = schema.tables.flatMap((table) =>
		table.indexes.map((index) => [
			table.name,
			index.name,
			index.columns.join(","),
			index.unique ? 1 : 0,
		]),
	);
	const names = new Set(schema.tables.map((table) => table.name));
	const references = BETTER_AUTH_FOREIGN_KEYS.filter((key) =>
		names.has(key.table),
	).map((key) => [key.table, key.column, key.references]);
	return [
		`WITH expected_column(tbl, col, type, required, pk, uniq) AS (VALUES ${rows(columns)}), expected_index(tbl, idx, cols, uniq) AS (VALUES ${rows(indexes)}), expected_reference(tbl, col, parent) AS (VALUES ${rows(references)})`,
		`SELECT 'column' AS kind, tbl AS tableName, col AS name FROM expected_column e WHERE NOT EXISTS (SELECT 1 FROM pragma_table_info(e.tbl) c WHERE c.name = e.col AND lower(c.type) = e.type AND c."notnull" = e.required AND (c.pk > 0) = e.pk) OR (e.uniq = 1 AND NOT EXISTS (SELECT 1 FROM pragma_index_list(e.tbl) l WHERE l."unique" = 1 AND l.partial = 0 AND ${INDEX_COLUMNS} = e.col))`,
		`UNION ALL SELECT 'index', tbl, idx FROM expected_index e WHERE NOT EXISTS (SELECT 1 FROM pragma_index_list(e.tbl) l WHERE l.name = e.idx AND l."unique" = e.uniq AND l.partial = 0 AND ${INDEX_COLUMNS} = e.cols)`,
		`UNION ALL SELECT 'reference', tbl, col FROM expected_reference e WHERE NOT ${referenceExists("e")}`,
	].join(" ");
}

export function planBetterAuthSqliteMigration(
	plan: BetterAuthRelationalMigrationPlan,
	options: { readonly storeId: string },
): InPlaceEvolvePlan {
	const inEffect = violationsQuery(plan.desiredSchema);
	const digest = createHash("sha256")
		.update(JSON.stringify([options.storeId, inEffect]))
		.digest("hex");
	return Object.freeze({
		migrationId: `better-auth-sqlite-${digest}`,
		expand: Object.freeze(expandStatements(plan)),
		backfill: Object.freeze([]),
		contract: Object.freeze([]),
		verify: Object.freeze({ afterBackfill: inEffect }),
		probes: Object.freeze({ expand: inEffect }),
	});
}

export async function readBetterAuthSqliteSchema(
	query: (
		sql: string,
	) => readonly JsonObject[] | Promise<readonly JsonObject[]>,
): Promise<SchemaIr> {
	const unsupported = await query(UNSUPPORTED_QUERY);
	if (unsupported.length > 0) {
		refuse(
			`Better Auth store is not in a shape this pack can migrate: ${unsupported.map((row) => String(row.problem)).join("; ")}`,
		);
	}
	const columns = await query(COLUMNS_QUERY);
	const indexes = await query(INDEXES_QUERY);
	return parseSchemaIr({
		contract: SCHEMA_IR_CONTRACT,
		dialect: "postgres",
		tables: [...new Set(columns.map((row) => String(row.tableName)))].map(
			(name) => ({
				name,
				columns: columns
					.filter((row) => row.tableName === name)
					.map((row) => ({
						name: String(row.columnName),
						type:
							CANONICAL_TYPE_BY_SQLITE.get(String(row.type)) ??
							String(row.type),
						nullable: Number(row.required) === 0,
						primaryKey: Number(row.primaryKey) > 0,
						unique: Number(row.uniqueColumn) === 1,
					})),
				indexes: [
					...new Set(
						indexes
							.filter((row) => row.tableName === name)
							.map((row) => String(row.indexName)),
					),
				].map((index) => {
					const entries = indexes.filter((row) => row.indexName === index);
					return {
						name: index,
						columns: entries.map((row) => String(row.columnName)),
						unique: entries.some((row) => Number(row.uniqueIndex) === 1),
					};
				}),
			}),
		),
	});
}
