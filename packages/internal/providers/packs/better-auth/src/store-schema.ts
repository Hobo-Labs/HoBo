import { parseSchemaIr, SCHEMA_IR_CONTRACT, type SchemaIr } from "@hobo/core";
import type { JsonObject } from "@hobo/data-core";
import { buildBetterAuthRelationalSchemaIr } from "./fixtures/better-auth-schema-ir.js";
import { refuse } from "./in-place-migration.js";

export type StoreQuery = (
	sql: string,
) => readonly JsonObject[] | Promise<readonly JsonObject[]>;

export interface StoreCatalog {
	readonly columns: string;
	readonly indexes: string;
	readonly missingReferences: string;
	readonly canonicalType: (type: string) => string;
}

export async function readStoreSchema(
	query: StoreQuery,
	config: Parameters<typeof buildBetterAuthRelationalSchemaIr>[0],
	catalog: StoreCatalog,
): Promise<SchemaIr> {
	const columns = await query(catalog.columns);
	const indexes = await query(catalog.indexes);
	const missingReferences = await query(catalog.missingReferences);
	const tables = buildBetterAuthRelationalSchemaIr(config).tables.flatMap(
		(declared) => {
			const names = new Set(declared.columns.map((column) => column.name));
			const declaredUnique = new Set(
				declared.columns
					.filter((column) => column.unique)
					.map((column) => column.name),
			);
			const stored = columns.filter(
				(row) =>
					row.tableName === declared.name && names.has(String(row.columnName)),
			);
			if (stored.length === 0) {
				if (columns.some((row) => row.tableName === declared.name)) {
					refuse(`unrelated table named ${declared.name}`);
				}
				return [];
			}
			for (const row of missingReferences) {
				if (row.tableName === declared.name) {
					refuse(
						`missing cascading reference on ${declared.name}.${row.columnName}`,
					);
				}
			}
			return [
				{
					name: declared.name,
					columns: stored.map((row) => {
						if (Number(row.primaryKey) > 0 && Number(row.required) === 0) {
							refuse(`nullable primary key ${declared.name}.${row.columnName}`);
						}
						return {
							name: String(row.columnName),
							type: catalog.canonicalType(String(row.type)),
							nullable: Number(row.required) === 0,
							primaryKey: Number(row.primaryKey) > 0,
							unique:
								declaredUnique.has(String(row.columnName)) &&
								Number(row.uniqueColumn) === 1,
						};
					}),
					indexes: declared.indexes.flatMap((index) => {
						const entries = indexes.filter(
							(row) =>
								row.tableName === declared.name && row.indexName === index.name,
						);
						if (entries.length === 0) return [];
						if (
							entries.some(
								(row) => Number(row.partial) === 1 || row.columnName === null,
							)
						) {
							refuse(`partial or expression index ${index.name}`);
						}
						return [
							{
								name: index.name,
								columns: entries.map((row) => String(row.columnName)),
								unique: entries.some((row) => Number(row.uniqueIndex) === 1),
							},
						];
					}),
				},
			];
		},
	);
	return parseSchemaIr({
		contract: SCHEMA_IR_CONTRACT,
		dialect: "postgres",
		tables,
	});
}
