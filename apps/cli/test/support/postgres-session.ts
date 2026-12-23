import { randomBytes } from "node:crypto";
import { TLSSocket } from "node:tls";
import pg from "pg";

const TIMEOUT_MS = 15_000;

export interface PostgresSession {
	readonly host: string;
	readonly port: number;
	readonly database: string;
	readonly user: string;
	readonly password: string;
	readonly ca?: string;
	readonly certificateNamesHost: boolean;
}

export interface ConformanceCase {
	readonly id: string;
	readonly passed: boolean;
	readonly code?: string;
}

async function withClient<T>(
	session: PostgresSession,
	body: (client: pg.Client) => Promise<T>,
): Promise<T> {
	const client = new pg.Client({
		host: session.host,
		port: session.port,
		database: session.database,
		user: session.user,
		password: session.password,
		ssl: {
			rejectUnauthorized: true,
			...(session.ca === undefined ? undefined : { ca: session.ca }),
			...(session.certificateNamesHost
				? undefined
				: { checkServerIdentity: () => undefined }),
		},
		connectionTimeoutMillis: TIMEOUT_MS,
		query_timeout: TIMEOUT_MS,
	});
	client.on("error", () => {});
	try {
		await client.connect();
		return await body(client);
	} finally {
		await client.end().catch(() => {});
	}
}

export function identifyServer(session: PostgresSession): Promise<string> {
	return withClient(session, async (client) => {
		const { rows } = await client.query<{ version: string }>(
			"SELECT current_setting('server_version') AS version",
		);
		return rows[0]?.version ?? "unknown";
	});
}

function requireThat(condition: boolean): void {
	if (!condition) throw new Error("unexpected answer");
}

async function refusedWith(work: Promise<object>): Promise<string> {
	try {
		await work;
	} catch (error) {
		return error instanceof pg.DatabaseError ? (error.code ?? "none") : "none";
	}
	return "accepted";
}

export async function checkPostgresProfile(
	session: PostgresSession,
): Promise<readonly ConformanceCase[]> {
	const schema = `hobo_${randomBytes(6).toString("hex")}`;
	const cases = {
		"verified-tls": () =>
			withClient(session, async ({ connection }) => {
				const { stream } = connection;
				requireThat(stream instanceof TLSSocket && stream.authorized);
			}),
		"rejects-wrong-password": async () => {
			const code = await refusedWith(
				withClient(
					{ ...session, password: randomBytes(24).toString("hex") },
					async (client) => client,
				),
			);
			requireThat(code.startsWith("28"));
		},
		"writable-primary": () =>
			withClient(session, async (client) => {
				const { rows } = await client.query<{ writable: boolean }>(
					"SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off' AS writable",
				);
				requireThat(rows[0]?.writable === true);
			}),
		"schema-and-constraints": () =>
			withClient(session, async (client) => {
				await client.query(`CREATE SCHEMA ${schema}`);
				await client.query(
					`CREATE TABLE ${schema}.parent (id integer PRIMARY KEY, body jsonb NOT NULL)`,
				);
				await client.query(
					`CREATE TABLE ${schema}.child (parent_id integer NOT NULL REFERENCES ${schema}.parent (id))`,
				);
				await client.query(
					`INSERT INTO ${schema}.parent (id, body) VALUES ($1, $2)`,
					[1, JSON.stringify({ kept: true })],
				);
				requireThat(
					(await refusedWith(
						client.query(`INSERT INTO ${schema}.parent VALUES (1, '{}')`),
					)) === "23505",
				);
				requireThat(
					(await refusedWith(
						client.query(`INSERT INTO ${schema}.child VALUES (2)`),
					)) === "23503",
				);
			}),
		"transaction-rollback": () =>
			withClient(session, async (client) => {
				await client.query("BEGIN");
				await client.query(`INSERT INTO ${schema}.parent VALUES (2, '{}')`);
				await client.query("ROLLBACK");
				const { rowCount } = await client.query(
					`SELECT 1 FROM ${schema}.parent WHERE id = 2`,
				);
				requireThat(rowCount === 0);
			}),
		"durable-across-sessions": () =>
			withClient(session, async (client) => {
				const { rowCount } = await client.query(
					`SELECT 1 FROM ${schema}.parent WHERE id = 1 AND body @> $1`,
					[JSON.stringify({ kept: true })],
				);
				requireThat(rowCount === 1);
			}),
		"listen-notify": () =>
			withClient(session, async (client) => {
				const payload = randomBytes(8).toString("hex");
				await client.query(`LISTEN ${schema}`);
				const received = new Promise<boolean>((resolve) => {
					const timer = setTimeout(() => resolve(false), TIMEOUT_MS);
					client.on("notification", (message) => {
						if (message.payload !== payload) return;
						clearTimeout(timer);
						resolve(true);
					});
				});
				await client.query("SELECT pg_notify($1, $2)", [schema, payload]);
				requireThat(await received);
			}),
	};
	const results: ConformanceCase[] = [];
	for (const [id, run] of Object.entries(cases)) {
		try {
			await run();
			results.push({ id, passed: true });
		} catch (error) {
			results.push({
				id,
				passed: false,
				code:
					error instanceof pg.DatabaseError
						? (error.code ?? "none")
						: "unexpected-answer",
			});
		}
	}
	return results;
}
