import type { SchemaColumn, SchemaIr } from "@hobo/core";
import type { InPlaceEvolvePlan } from "@hobo/data-core";
import type { buildBetterAuthRelationalSchemaIr } from "./fixtures/better-auth-schema-ir.js";
import {
	ALL_REFERENCES,
	expectations,
	type MigrationDialect,
	planInPlaceMigration,
} from "./in-place-migration.js";
import type { BetterAuthRelationalMigrationPlan } from "./migrations.js";
import { readStoreSchema, type StoreQuery } from "./store-schema.js";

const STORED = `stored_table AS (SELECT c.oid, c.relname::text AS tbl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')), stored_index AS (SELECT t.tbl, i.relname::text AS idx, x.indrelid, x.indisunique AS uniq, x.indisprimary AS pk, NOT x.indisvalid OR x.indpred IS NOT NULL OR x.indexprs IS NOT NULL AS partial, (SELECT string_agg(a.attname, ',' ORDER BY k.position) FROM unnest(x.indkey::int2[]) WITH ORDINALITY k(attnum, position) JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum WHERE k.position <= x.indnkeyatts) AS cols FROM stored_table t JOIN pg_index x ON x.indrelid = t.oid JOIN pg_class i ON i.oid = x.indexrelid), stored_column AS (SELECT t.tbl, a.attname::text AS col, a.attnum AS position, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required, EXISTS (SELECT 1 FROM stored_index x WHERE x.indrelid = t.oid AND x.pk AND x.cols = a.attname) AS pk, EXISTS (SELECT 1 FROM stored_index x WHERE x.indrelid = t.oid AND x.uniq AND NOT x.partial AND x.cols = a.attname) AS uniq FROM stored_table t JOIN pg_attribute a ON a.attrelid = t.oid WHERE a.attnum > 0 AND NOT a.attisdropped), stored_reference AS (SELECT t.tbl, a.attname::text AS col, p.tbl AS parent FROM stored_table t JOIN pg_constraint f ON f.conrelid = t.oid AND f.contype = 'f' AND f.confdeltype = 'c' AND f.convalidated JOIN stored_table p ON p.oid = f.confrelid JOIN pg_attribute a ON a.attrelid = t.oid AND f.conkey = ARRAY[a.attnum] JOIN pg_attribute r ON r.attrelid = p.oid AND f.confkey = ARRAY[r.attnum] AND r.attname = 'id')`;

const COLUMNS_QUERY = `WITH ${STORED} SELECT tbl AS "tableName", col AS "columnName", type, required::int AS required, pk::int AS "primaryKey", uniq::int AS "uniqueColumn" FROM stored_column ORDER BY tbl, position`;

const INDEXES_QUERY = `WITH ${STORED} SELECT x.tbl AS "tableName", x.idx AS "indexName", x.uniq::int AS "uniqueIndex", x.partial::int AS partial, k.col AS "columnName" FROM stored_index x LEFT JOIN LATERAL string_to_table(x.cols, ',') WITH ORDINALITY k(col, position) ON true ORDER BY x.tbl, x.idx, k.position`;

const MISSING_REFERENCES_QUERY = `WITH ${STORED}, ${ALL_REFERENCES} SELECT e.tbl AS "tableName", e.col AS "columnName" FROM expected_reference e JOIN stored_column c ON c.tbl = e.tbl AND c.col = e.col WHERE NOT EXISTS (SELECT 1 FROM stored_reference f WHERE f.tbl = e.tbl AND f.col = e.col AND f.parent = e.parent)`;

const columnType = (_table: string, column: SchemaColumn): string =>
	column.type;

const POSTGRES: MigrationDialect = Object.freeze({
	id: "postgres",
	name: "PostgreSQL",
	columnType,
	references: "after-tables",
	violationsQuery: (schema: SchemaIr) =>
		[
			`WITH ${STORED}, ${expectations(schema, columnType)}`,
			`SELECT 'column' AS kind, tbl AS "tableName", col AS name FROM expected_column e WHERE NOT EXISTS (SELECT 1 FROM stored_column c WHERE c.tbl = e.tbl AND c.col = e.col AND c.type = e.type AND c.required::int = e.required AND c.pk::int = e.pk AND c.uniq::int >= e.uniq)`,
			`UNION ALL SELECT 'index', tbl, idx FROM expected_index e WHERE NOT EXISTS (SELECT 1 FROM stored_index x WHERE x.tbl = e.tbl AND x.idx = e.idx AND x.uniq::int = e.uniq AND NOT x.partial AND x.cols = e.cols)`,
			`UNION ALL SELECT 'reference', tbl, col FROM expected_reference e WHERE NOT EXISTS (SELECT 1 FROM stored_reference f WHERE f.tbl = e.tbl AND f.col = e.col AND f.parent = e.parent)`,
		].join(" "),
});

export function planBetterAuthPostgresMigration(
	plan: BetterAuthRelationalMigrationPlan,
	options: { readonly storeId: string },
): InPlaceEvolvePlan {
	return planInPlaceMigration(plan, options.storeId, POSTGRES);
}

export function readBetterAuthPostgresSchema(
	query: StoreQuery,
	config: Parameters<typeof buildBetterAuthRelationalSchemaIr>[0],
): Promise<SchemaIr> {
	return readStoreSchema(query, config, {
		columns: COLUMNS_QUERY,
		indexes: INDEXES_QUERY,
		missingReferences: MISSING_REFERENCES_QUERY,
		canonicalType: (type) => type,
	});
}
