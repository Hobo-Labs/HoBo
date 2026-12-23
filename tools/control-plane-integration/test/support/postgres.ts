import { randomUUID } from "node:crypto";
import type { PostgresFleetMember } from "@hobo/data-eventstore-postgres";
import pg from "pg";

export const SERVER = process.env.HOBO_TEST_POSTGRES_URL ?? "";
const RUN = randomUUID().replaceAll("-", "").slice(0, 10);
const databases: string[] = [];

export async function sql(
	connectionString: string,
	text: string,
): Promise<readonly Record<string, string>[]> {
	const client = new pg.Client({ connectionString });
	await client.connect();
	try {
		return (await client.query(text)).rows;
	} finally {
		await client.end();
	}
}

export async function database(id: string): Promise<PostgresFleetMember> {
	const name = `hobo_tenancy_${RUN}_${id}`;
	await sql(SERVER, `CREATE DATABASE ${name}`);
	databases.push(name);
	const url = new URL(SERVER);
	url.pathname = `/${name}`;
	return { id, connectionString: url.href };
}

export async function dropDatabases(): Promise<void> {
	for (const name of databases.splice(0))
		await sql(SERVER, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}

export function poolOf(member: PostgresFleetMember, schema: string): pg.Pool {
	const pool = new pg.Pool({
		connectionString: member.connectionString,
		max: 4,
		options: `-c search_path=${schema}`,
	});
	pool.on("error", () => {});
	return pool;
}
