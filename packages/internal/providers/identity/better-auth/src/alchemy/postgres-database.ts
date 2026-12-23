import {
	BetterAuthMigrationError,
	Database,
	type DatabaseService,
} from "@alchemy.run/better-auth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import pg from "pg";

export type PostgresBetterAuthDatabaseOptions = Readonly<{
	readonly connectionString: Redacted.Redacted<string>;
	readonly schema?: string;
	readonly maxConnections?: number;
	readonly connectTimeoutMs?: number;
	readonly queryTimeoutMs?: number;
}>;

export function createPostgresBetterAuthDatabaseLayer(
	options: PostgresBetterAuthDatabaseOptions,
): Layer.Layer<Database> {
	const schema = options.schema ?? "public";
	const searchPath = `"${schema.replaceAll('"', '""')}"`;
	const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
	const queryTimeoutMs = options.queryTimeoutMs ?? 15_000;
	const openPool = Effect.acquireRelease(
		Effect.sync(() => {
			const pool = new pg.Pool({
				connectionString: Redacted.value(options.connectionString),
				max: options.maxConnections ?? 10,
				connectionTimeoutMillis: connectTimeoutMs,
				query_timeout: queryTimeoutMs,
				keepAlive: true,
				onConnect: async (client) => {
					client.on("error", () => {});
					await client.query(
						"SELECT set_config('search_path', $1, false), set_config('statement_timeout', $2, false)",
						[searchPath, String(queryTimeoutMs)],
					);
				},
			});
			pool.on("error", () => {});
			return pool;
		}),
		(pool) =>
			Effect.promise(() => pool.end()).pipe(
				Effect.timeoutOption(connectTimeoutMs),
				Effect.ignore,
			),
	);

	return Layer.effect(
		Database,
		Effect.gen(function* () {
			const pool = yield* openPool;
			const { host, port, database } = new pg.Client({
				connectionString: Redacted.value(options.connectionString),
			});
			const connect = Effect.tryPromise({
				try: async () => {
					const found = await pool.query(
						"SELECT 1 WHERE current_schema() = $1",
						[schema],
					);
					if (found.rowCount === 0) {
						throw new Error(
							`schema ${searchPath} does not exist, or this role may not use it`,
						);
					}
					return pool;
				},
				catch: (cause) =>
					new BetterAuthMigrationError({
						message: `Failed to open the PostgreSQL Better Auth database at ${host}:${port}`,
						cause,
					}),
			});
			return {
				provider: "postgres",
				runtime: Effect.succeed(pool),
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
