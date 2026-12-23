import { createHash } from "node:crypto";
import type { SchemaColumn, SchemaIr, SchemaTable } from "@hobo/core";
import type { InPlaceEvolvePlan } from "@hobo/data-core";
import { isJsonString } from "@hobo/identity-auth-adapter-contract/json";
import { BetterAuthBundlePlanError } from "./errors.js";
import { BETTER_AUTH_FOREIGN_KEYS } from "./fixtures/better-auth-schema-ir.js";
import type { BetterAuthRelationalMigrationPlan } from "./migrations.js";

export interface MigrationDialect {
	readonly id: "sqlite" | "postgres";
	readonly name: string;
	readonly columnType: (table: string, column: SchemaColumn) => string;
	readonly references: "inline" | "after-tables";
	readonly violationsQuery: (schema: SchemaIr) => string;
}

export function identifier(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

function literal(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

export function rows(
	entries: readonly (readonly (string | number)[])[],
): string {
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

export const ALL_REFERENCES = `expected_reference(tbl, col, parent) AS (VALUES ${rows(BETTER_AUTH_FOREIGN_KEYS.map((key) => [key.table, key.column, key.references]))})`;

export function refuse(message: string): never {
	throw new BetterAuthBundlePlanError(
		"BETTER_AUTH_BUNDLE_PORT_INVALID",
		message,
		"move the store to a schema this pack can expand in place; it adds tables, indexes and nullable columns, and never rebuilds or rewrites a table",
	);
}

export function expectations(
	schema: SchemaIr,
	columnType: MigrationDialect["columnType"],
): string {
	const columns = schema.tables.flatMap((table) =>
		table.columns.map((column) => [
			table.name,
			column.name,
			columnType(table.name, column),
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
	return `expected_column(tbl, col, type, required, pk, uniq) AS (VALUES ${rows(columns)}), expected_index(tbl, idx, cols, uniq) AS (VALUES ${rows(indexes)}), expected_reference(tbl, col, parent) AS (VALUES ${rows(references)})`;
}

function referenceClause(table: string, column: string): string | undefined {
	const reference = BETTER_AUTH_FOREIGN_KEYS.find(
		(key) => key.table === table && key.column === column,
	);
	return reference === undefined
		? undefined
		: `references ${identifier(reference.references)} ("id") on delete cascade`;
}

function columnDefinition(
	dialect: MigrationDialect,
	table: string,
	column: SchemaColumn,
): string {
	const reference = referenceClause(table, column.name);
	return [
		identifier(column.name),
		dialect.columnType(table, column),
		...(column.nullable ? [] : ["not null"]),
		...(column.primaryKey ? ["primary key"] : []),
		...(column.unique && !column.primaryKey ? ["unique"] : []),
		...(reference === undefined || dialect.references !== "inline"
			? []
			: [reference]),
	].join(" ");
}

function desiredTable(schema: SchemaIr, name: string): SchemaTable {
	return (
		schema.tables.find((table) => table.name === name) ??
		refuse(`migration step names unknown table ${name}`)
	);
}

function expandStatements(
	plan: BetterAuthRelationalMigrationPlan,
	dialect: MigrationDialect,
): string[] {
	const references: string[] = [];
	const addReferences = (table: string, columns: readonly SchemaColumn[]) => {
		if (dialect.references !== "after-tables") return;
		for (const column of columns) {
			const reference = referenceClause(table, column.name);
			if (reference === undefined) continue;
			references.push(
				`alter table ${identifier(table)} add foreign key (${identifier(column.name)}) ${reference}`,
			);
		}
	};
	const statements = plan.migrationPlan.steps.map((step) => {
		const table = desiredTable(plan.desiredSchema, step.table);
		if (step.kind === "create-table") {
			addReferences(table.name, table.columns);
			return `create table ${identifier(table.name)} (${table.columns
				.map((column) => columnDefinition(dialect, table.name, column))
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
				addReferences(table.name, [column]);
				return `alter table ${identifier(table.name)} add column ${columnDefinition(dialect, table.name, column)}`;
			}
		}
		return refuse(
			`this pack does not apply step ${step.kind} on ${step.table}.${step.column ?? step.index ?? ""} to ${dialect.name} in place`,
		);
	});
	return [...statements, ...references];
}

export function planInPlaceMigration(
	plan: BetterAuthRelationalMigrationPlan,
	storeId: string,
	dialect: MigrationDialect,
): InPlaceEvolvePlan {
	const inEffect = dialect.violationsQuery(plan.desiredSchema);
	const digest = createHash("sha256")
		.update(JSON.stringify([storeId, inEffect]))
		.digest("hex");
	return Object.freeze({
		migrationId: `better-auth-${dialect.id}-${digest}`,
		expand: Object.freeze(expandStatements(plan, dialect)),
		backfill: Object.freeze([]),
		contract: Object.freeze([]),
		verify: Object.freeze({ afterBackfill: inEffect }),
		probes: Object.freeze({ expand: inEffect }),
	});
}
