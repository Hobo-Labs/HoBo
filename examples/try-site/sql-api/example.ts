import { PGlite } from "@electric-sql/pglite";
import { CLOUDFLARE_TEMPORARY_D1 } from "@hobo/cloud-cloudflare";
import {
	POSTGRES_DATA_MOUNT_PATH,
	POSTGRES_PORT,
	postgresImageReference,
} from "@hobo/packs-postgres-oci";
import pg from "pg";
import type { DeveloperExample } from "../developer/example.js";
import { createRecords, recordsApi, type SqlStore } from "./records.js";

async function openOffline() {
	const database = await PGlite.create();
	const store: SqlStore = {
		query: async <Row>(sql: string, values: readonly unknown[] = []) =>
			(await database.query<Row>(sql, [...values])).rows,
	};
	await createRecords(store);
	return {
		store,
		software: await version(store, "PGlite"),
		close: () => database.close(),
	};
}

async function connect(connectionString: string) {
	const pool = new pg.Pool({
		connectionString,
		connectionTimeoutMillis: 2_000,
		query_timeout: 5_000,
	});
	pool.on("error", () => undefined);
	const store: SqlStore = {
		query: async <Row>(sql: string, values: readonly unknown[] = []) =>
			(await pool.query(sql, [...values])).rows as Row[],
	};
	try {
		await createRecords(store);
		return {
			store,
			software: await version(store, "PostgreSQL"),
			close: () => pool.end(),
		};
	} catch (error) {
		await pool.end();
		throw error;
	}
}

async function version({ query }: SqlStore, name: string) {
	const [row] = await query<{ server_version: string }>("show server_version");
	return `${name} ${row?.server_version}`;
}

const title = "Repair the drawer";

export const sqlApi: DeveloperExample<SqlStore> = {
	id: "sql-api",
	title: "SQL API",
	port: 4328,
	storePort: 14441,
	recipe: "recipe.cloudflare-neon.portable-sql-api/v1",
	stores: { standard: "postgres", others: { d1: CLOUDFLARE_TEMPORARY_D1 } },
	container: {
		image: postgresImageReference,
		port: POSTGRES_PORT,
		dataPath: POSTGRES_DATA_MOUNT_PATH,
		env: ["POSTGRES_HOST_AUTH_METHOD=trust"],
		command: [],
		url: (address) => `postgres://postgres@${address}/postgres`,
	},
	openOffline,
	connect,
	api: recordsApi,
	walkthrough: [
		{ method: "GET", path: "/records/1" },
		{ method: "POST", path: "/records", body: { title } },
		{ method: "GET", path: "/records/1" },
	],
	refused: { method: "POST", path: "/records", body: { title: "" } },
	kept: { method: "GET", path: "/records/1" },
};
