import { Socket } from "node:net";
import {
	BetterAuthMigrationError,
	Database,
	type DatabaseService,
} from "@alchemy.run/better-auth";
import { APIError } from "better-auth/api";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Semaphore from "effect/Semaphore";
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

function lease(
	pool: pg.Pool,
	transactions: Semaphore.Semaphore,
	waitMs: number,
): PostgresPoolClient {
	let client: Promise<pg.PoolClient> | undefined;
	let inTransaction = false;
	let lost = false;

	const open = async (sql: string): Promise<pg.PoolClient> => {
		if (/^\s*(begin|start transaction)\b/iu.test(sql)) {
			const admitted = await Effect.runPromise(
				transactions.take(1).pipe(Effect.timeoutOption(waitMs)),
			);
			if (Option.isNone(admitted)) {
				throw new APIError("SERVICE_UNAVAILABLE", {
					code: "AUTH_BUSY",
					message: "Too many sign-ups are in progress. Try again shortly.",
				});
			}
			inTransaction = true;
		}
		return await pool.connect();
	};

	const leased: PostgresPoolClient = Object.create(null, {
		query: {
			value: async (sql: string, parameters: readonly unknown[]) => {
				client ??= open(sql);
				const connected = await client;
				try {
					return await connected.query(sql, [...parameters]);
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
			value: async (destroy?: boolean) => {
				const connected = await client?.catch(() => undefined);
				connected?.release(
					destroy === true || lost || connected.getTransactionStatus() !== "I",
				);
				if (inTransaction) Effect.runSync(transactions.release(1));
			},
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
		const sockets = new Set<Socket>();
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
					stream: () => {
						const socket = new Socket();
						sockets.add(socket);
						socket.once("close", () => sockets.delete(socket));
						return socket;
					},
					onConnect: async (client) => {
						client.on("error", () => {});
						const timeout = String(limits.queryTimeoutMs);
						await client.query(
							"SELECT set_config('search_path', $1, false), set_config('statement_timeout', $2, false), set_config('idle_in_transaction_session_timeout', $2, false)",
							[searchPath, timeout],
						);
					},
				});
				pool.on("error", () => {});
				return pool;
			}),
			(pool) =>
				Effect.promise(() => pool.end()).pipe(
					Effect.timeoutOption(connectTimeoutMs),
					Effect.ensuring(
						Effect.sync(() => {
							for (const socket of sockets) socket.destroy();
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
			if (!Number.isInteger(max) || max < 2) {
				return yield* Effect.die(
					new Error(
						`maxConnections must be a whole number of at least 2, not ${max}`,
					),
				);
			}
			const transactions = Semaphore.makeUnsafe(Math.floor(max / 2));
			const pool = yield* openPool({
				max,
				queryTimeoutMs,
			});
			const serving: PostgresPool = {
				options: {},
				connect: async () => lease(pool, transactions, connectTimeoutMs),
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
