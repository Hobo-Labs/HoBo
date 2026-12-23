import {
	BetterAuthMigrationError,
	Database,
	type DatabaseService,
} from "@alchemy.run/better-auth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
	PostgresDialect,
	type PostgresPool,
	type PostgresPoolClient,
} from "kysely";
import pg from "pg";

export type PostgresBetterAuthDatabaseOptions = Readonly<{
	readonly connectionString: Redacted.Redacted<string>;
	readonly schema?: string;
	readonly maxConnections?: number;
	readonly connectTimeoutMs?: number;
	readonly queryTimeoutMs?: number;
}>;

export const CONCURRENT_SIGN_UPS = 4;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function requireStatedTransport(connectionString: string): void {
	const { host, ssl } = new pg.Client({ connectionString });
	const local = host.startsWith("/") || LOOPBACK.has(host);
	const stated =
		URL.canParse(connectionString) &&
		new URL(connectionString).searchParams.get("sslmode") === "disable";
	if (local || ssl || stated) return;
	throw new Error(
		`The PostgreSQL URL for ${host} does not say whether to use TLS. Add sslmode=verify-full, or sslmode=disable to send sessions unencrypted.`,
	);
}

async function checkOut(pool: pg.Pool): Promise<PostgresPoolClient> {
	const client = await pool.connect();
	const query = client.query.bind(client);
	let lost = false;
	const leased: PostgresPoolClient = Object.create(client, {
		query: {
			value: async (sql: string, parameters: readonly unknown[]) => {
				try {
					return await query(sql, [...parameters]);
				} catch (cause) {
					lost ||=
						!(cause instanceof pg.DatabaseError) ||
						cause.severity === "FATAL" ||
						cause.severity === "PANIC";
					throw cause;
				}
			},
		},
		release: {
			value: (destroy?: boolean) =>
				client.release(
					destroy === true || lost || client.getTransactionStatus() !== "I",
				),
		},
	});
	return leased;
}

export function createPostgresBetterAuthDatabaseLayer(
	options: PostgresBetterAuthDatabaseOptions,
): Layer.Layer<Database> {
	const schema = options.schema ?? "public";
	const searchPath = `"${schema.replaceAll('"', '""')}"`;
	const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
	const queryTimeoutMs = options.queryTimeoutMs ?? 15_000;

	const openPool = (limits: {
		readonly max: number;
		readonly queryTimeoutMs: number;
	}) => {
		const open = new Set<pg.Client>();
		return Effect.acquireRelease(
			Effect.sync(() => {
				const connectionString = Redacted.value(options.connectionString);
				requireStatedTransport(connectionString);
				const pool = new pg.Pool({
					connectionString,
					max: limits.max,
					connectionTimeoutMillis: connectTimeoutMs,
					query_timeout: limits.queryTimeoutMs,
					keepAlive: true,
					onConnect: async (client) => {
						client.on("error", () => {});
						if (client instanceof pg.Client) open.add(client);
						const timeout = String(limits.queryTimeoutMs);
						await client.query(
							"SELECT set_config('search_path', $1, false), set_config('statement_timeout', $2, false), set_config('idle_in_transaction_session_timeout', $2, false)",
							[searchPath, timeout],
						);
					},
				});
				pool.on("error", () => {});
				pool.on("remove", (client) => {
					if (client instanceof pg.Client) open.delete(client);
				});
				return pool;
			}),
			(pool) =>
				Effect.promise(() => pool.end()).pipe(
					Effect.timeoutOption(connectTimeoutMs),
					Effect.ensuring(
						Effect.sync(() => {
							for (const client of open) client.end().catch(() => {});
						}),
					),
					Effect.ignore,
				),
		);
	};

	return Layer.effect(
		Database,
		Effect.gen(function* () {
			const max = options.maxConnections ?? 10;
			if (max <= CONCURRENT_SIGN_UPS) {
				return yield* Effect.die(
					new Error(
						`maxConnections must be above ${CONCURRENT_SIGN_UPS}, or sign-ups could hold every connection`,
					),
				);
			}
			const pool = yield* openPool({
				max,
				queryTimeoutMs,
			});
			const serving: PostgresPool = {
				options: {},
				connect: () => checkOut(pool),
				end: async () => {},
			};
			const { host, port, database } = new pg.Client({
				connectionString: Redacted.value(options.connectionString),
			});
			const connect = Effect.gen(function* () {
				const migrating = yield* openPool({ max: 1, queryTimeoutMs: 0 });
				return yield* Effect.tryPromise({
					try: async () => {
						const found = await migrating.query(
							"SELECT 1 WHERE current_schema() = $1",
							[schema],
						);
						if (found.rowCount === 0) {
							throw new Error(
								`schema ${searchPath} does not exist, or this role may not use it`,
							);
						}
						return migrating;
					},
					catch: (cause) =>
						new BetterAuthMigrationError({
							message: `Failed to open the PostgreSQL Better Auth database at ${host}:${port}`,
							cause,
						}),
				}).pipe(
					Effect.timeoutOrElse({
						duration: connectTimeoutMs + queryTimeoutMs,
						orElse: () =>
							Effect.fail(
								new BetterAuthMigrationError({
									message: `The PostgreSQL Better Auth database at ${host}:${port} did not answer in time`,
								}),
							),
					}),
				);
			});
			return {
				provider: "postgres",
				runtime: Effect.succeed({
					dialect: new PostgresDialect({ pool: serving }),
					type: "postgres",
					transaction: true,
				}),
				migrate: {
					identity: {
						driver: "pg",
						host,
						port,
						database: database ?? "",
						schema,
					},
					connect: Effect.succeed(connect),
				},
			} satisfies DatabaseService;
		}),
	);
}
