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
}>;

export function createPostgresBetterAuthDatabaseLayer(
	options: PostgresBetterAuthDatabaseOptions,
): Layer.Layer<Database> {
	const schema = options.schema ?? "public";
	const searchPath = `"${schema.replaceAll('"', '""')}"`;
	const openPool = Effect.acquireRelease(
		Effect.sync(() => {
			const pool = new pg.Pool({
				connectionString: Redacted.value(options.connectionString),
				max: options.maxConnections ?? 10,
				connectionTimeoutMillis: options.connectTimeoutMs ?? 10_000,
				onConnect: async (client) => {
					await client.query("SELECT set_config('search_path', $1, false)", [
						searchPath,
					]);
				},
			});
			pool.on("error", () => {});
			return pool;
		}),
		(pool) => Effect.promise(() => pool.end()).pipe(Effect.ignore),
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
						"SELECT 1 FROM pg_namespace WHERE nspname = $1",
						[schema],
					);
					if (found.rowCount === 0) {
						throw new Error(`schema ${searchPath} does not exist`);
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
