import type { SchemaColumn, SchemaIr } from "@hobo/core";
import type { InPlaceEvolvePlan } from "@hobo/data-core";
import type { buildBetterAuthRelationalSchemaIr } from "./fixtures/better-auth-schema-ir.js";
import {
	ALL_REFERENCES,
	expectations,
	type MigrationDialect,
	planInPlaceMigration,
	refuse,
} from "./in-place-migration.js";
import type { BetterAuthRelationalMigrationPlan } from "./migrations.js";
import { readStoreSchema, type StoreQuery } from "./store-schema.js";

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

const INDEX_COLUMNS =
	"(SELECT group_concat(coalesce(i.name, '')) FROM pragma_index_info(l.name) i)";

const COLUMNS_QUERY = `SELECT m.name AS tableName, c.name AS columnName, lower(c.type) AS type, c."notnull" AS required, c.pk AS primaryKey, EXISTS (SELECT 1 FROM pragma_index_list(m.name) l WHERE l."unique" = 1 AND l.partial = 0 AND ${INDEX_COLUMNS} = c.name) AS uniqueColumn FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' ORDER BY m.name, c.cid`;

const INDEXES_QUERY = `SELECT m.name AS tableName, l.name AS indexName, l."unique" AS uniqueIndex, l.partial AS partial, i.name AS columnName FROM sqlite_master m JOIN pragma_index_list(m.name) l JOIN pragma_index_info(l.name) i WHERE m.type = 'table' ORDER BY m.name, l.name, i.seqno`;

const MISSING_REFERENCES_QUERY = `WITH ${ALL_REFERENCES} SELECT e.tbl AS tableName, e.col AS columnName FROM expected_reference e JOIN pragma_table_info(e.tbl) c ON c.name = e.col WHERE NOT ${referenceExists("e")}`;

function referenceExists(row: string): string {
	return `EXISTS (SELECT 1 FROM pragma_foreign_key_list(${row}.tbl) f WHERE f."from" = ${row}.col AND f."table" = ${row}.parent AND f."to" = 'id' AND f.on_delete = 'CASCADE')`;
}

function sqliteType(table: string, column: SchemaColumn): string {
	return (
		SQLITE_TYPE_BY_CANONICAL.get(column.type) ??
		refuse(
			`column ${table}.${column.name} has type ${column.type}, which has no SQLite mapping`,
		)
	);
}

const SQLITE: MigrationDialect = Object.freeze({
	id: "sqlite",
	name: "SQLite",
	columnType: sqliteType,
	references: "inline",
	violationsQuery: (schema: SchemaIr) =>
		[
			`WITH ${expectations(schema, sqliteType)}`,
			`SELECT 'column' AS kind, tbl AS tableName, col AS name FROM expected_column e WHERE NOT EXISTS (SELECT 1 FROM pragma_table_info(e.tbl) c WHERE c.name = e.col AND lower(c.type) = e.type AND c."notnull" = e.required AND (c.pk > 0) = e.pk) OR (e.uniq = 1 AND NOT EXISTS (SELECT 1 FROM pragma_index_list(e.tbl) l WHERE l."unique" = 1 AND l.partial = 0 AND ${INDEX_COLUMNS} = e.col))`,
			`UNION ALL SELECT 'index', tbl, idx FROM expected_index e WHERE NOT EXISTS (SELECT 1 FROM pragma_index_list(e.tbl) l WHERE l.name = e.idx AND l."unique" = e.uniq AND l.partial = 0 AND ${INDEX_COLUMNS} = e.cols)`,
			`UNION ALL SELECT 'reference', tbl, col FROM expected_reference e WHERE NOT ${referenceExists("e")}`,
		].join(" "),
});

export function planBetterAuthSqliteMigration(
	plan: BetterAuthRelationalMigrationPlan,
	options: { readonly storeId: string },
): InPlaceEvolvePlan {
	return planInPlaceMigration(plan, options.storeId, SQLITE);
}

export function readBetterAuthSqliteSchema(
	query: StoreQuery,
	config: Parameters<typeof buildBetterAuthRelationalSchemaIr>[0],
): Promise<SchemaIr> {
	return readStoreSchema(query, config, {
		columns: COLUMNS_QUERY,
		indexes: INDEXES_QUERY,
		missingReferences: MISSING_REFERENCES_QUERY,
		canonicalType: (type) => CANONICAL_TYPE_BY_SQLITE.get(type) ?? type,
	});
}
