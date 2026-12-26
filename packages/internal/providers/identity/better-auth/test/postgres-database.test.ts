import { randomUUID } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { SecondaryStorage } from "@alchemy.run/better-auth";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { Kysely, sql } from "kysely";
import pg from "pg";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";
import {
	createNodeSqliteBetterAuthDatabaseLayer,
	createPostgresBetterAuthDatabaseLayer,
	Database,
	RuntimeContext,
	runHoboBetterAuthMigrations,
	verifyHoboBetterAuthSchema,
} from "../src/alchemy/index.js";
import {
	buildConfigLayer,
	createAuthServerLayer,
	decodeMeResponse,
	extractCookieHeader,
} from "./auth-server.js";

const withStatedTransport = (configured: string) => {
	const url = new URL(configured);
	if (!url.searchParams.has("sslmode")) {
		url.searchParams.set("sslmode", "disable");
	}
	return url.toString();
};
const configuredUrl = process.env.HOBO_TEST_POSTGRES_URL;
const LIVE_URL = configuredUrl && withStatedTransport(configuredUrl);
const BASE_URL = "http://127.0.0.1";

const databaseLayer = (schema: string, url = LIVE_URL ?? "") =>
	createPostgresBetterAuthDatabaseLayer({
		connectionString: Redacted.make(url),
		schema,
		connectTimeoutMs: 2_000,
	});

const onBox = <A, E>(
	database: ReturnType<typeof databaseLayer>,
	body: Effect.Effect<A, E, HttpClient.HttpClient>,
) =>
	Effect.runPromise(
		body.pipe(
			Effect.provide(createAuthServerLayer({ database, baseUrl: BASE_URL })),
		),
	);

const requestSignUp = (email: string) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient;
		const response = yield* client.execute(
			HttpClientRequest.post("/api/auth/sign-up/email").pipe(
				HttpClientRequest.setHeader("origin", BASE_URL),
				HttpClientRequest.bodyJsonUnsafe({
					email,
					password: "synthetic-fixture-password",
					name: "Postgres Owner",
				}),
			),
		);
		return response;
	});

const signUpAs = (email: string) =>
	Effect.gen(function* () {
		const response = yield* requestSignUp(email);
		expect(response.status).toBe(200);
		return extractCookieHeader(response.headers);
	});
const signUp = signUpAs("postgres@hobo.test");

const me = (cookie: string) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient;
		const response = yield* client.execute(
			HttpClientRequest.get("/api/me").pipe(
				HttpClientRequest.setHeader("cookie", cookie),
			),
		);
		return {
			status: response.status,
			email:
				response.status === 200
					? decodeMeResponse(yield* response.json).email
					: undefined,
		};
	});

const signOut = (
	cookie: string,
	body: { readonly callbackURL?: number } = {},
) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient;
		const response = yield* client.execute(
			HttpClientRequest.post("/api/auth/sign-out").pipe(
				HttpClientRequest.setHeader("origin", BASE_URL),
				HttpClientRequest.setHeader("cookie", cookie),
				HttpClientRequest.bodyJsonUnsafe(body),
			),
		);
		return response.status;
	});

const READY_FOR_QUERY = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);

async function stallingProxy(options?: { readonly silentAfterLogin: true }) {
	const { host, port } = new pg.Client({ connectionString: LIVE_URL });
	const upstream = host.startsWith("/")
		? { path: join(host, `.s.PGSQL.${port}`) }
		: { host, port };
	const sockets: Socket[] = [];
	const stalled = new Set<Socket>();
	const server = createServer({ allowHalfOpen: true }, (inbound) => {
		const outbound = connect(upstream);
		for (const [from, to] of [
			[inbound, outbound],
			[outbound, inbound],
		] as const) {
			sockets.push(from);
			from.on("error", () => {});
			from.on("close", () => to.destroy());
			from.pipe(to);
			from.on("data", (chunk: Buffer) => {
				const ready = from === outbound && chunk.includes(READY_FOR_QUERY);
				if (options?.silentAfterLogin && ready) inbound.unpipe().resume();
			});
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || !(address instanceof Object)) {
		throw new Error("proxy has no port");
	}
	const url = new URL(LIVE_URL ?? "");
	url.hostname = "127.0.0.1";
	url.port = String(address.port);
	url.searchParams.delete("host");
	return {
		url: url.toString(),
		openClients() {
			const clients = sockets.filter(
				(socket, index) => index % 2 === 0 && !socket.destroyed,
			);
			for (const client of clients) client.write("x");
			return clients.length;
		},
		stall() {
			for (const socket of sockets) {
				socket.unpipe();
				socket.pause();
				stalled.add(socket);
			}
		},
		goQuiet() {
			for (const socket of sockets) socket.unpipe().resume();
		},
		resume() {
			for (const [index, socket] of sockets.entries()) {
				const peer = sockets[index % 2 === 0 ? index + 1 : index - 1];
				if (stalled.has(socket) && peer !== undefined) socket.pipe(peer);
			}
		},
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

const verify = (database: ReturnType<typeof databaseLayer>) =>
	Effect.runPromiseExit(
		verifyHoboBetterAuthSchema().pipe(
			Effect.provide(
				Layer.mergeAll(
					database,
					buildConfigLayer({ baseUrl: BASE_URL }),
					RuntimeContext.phantom,
				),
			),
		),
	);

describe("createPostgresBetterAuthDatabaseLayer", () => {
	it("reports an unreachable server without naming its credentials", async () => {
		const outcome = await verify(
			databaseLayer(
				"public",
				"postgresql://synthetic-user:synthetic-password@127.0.0.1:1/auth",
			),
		);
		expect(Exit.isFailure(outcome)).toBe(true);
		const report = JSON.stringify(outcome);
		expect(report).toContain("127.0.0.1:1");
		expect(report).not.toContain("synthetic-password");
	});

	it.each([1, 2.5, Number.NaN])(
		"refuses a pool of %s connections",
		async (maxConnections) => {
			const outcome = await verify(
				createPostgresBetterAuthDatabaseLayer({
					connectionString: Redacted.make("postgresql://127.0.0.1:1/auth"),
					maxConnections,
				}),
			);
			expect(String(outcome)).toContain("maxConnections must be");
		},
	);

	it.each(["", "?sslmode="])(
		"refuses a remote URL that does not choose TLS (%j)",
		async (query) => {
			const outcome = await verify(
				databaseLayer(
					"public",
					`postgresql://user:synthetic@db.example/auth${query}`,
				),
			);
			expect(String(outcome)).toContain("does not say whether to use TLS");
			expect(String(outcome)).not.toContain("synthetic@");
		},
	);

	it.each([
		["SQLite", createNodeSqliteBetterAuthDatabaseLayer(":memory:")],
		["PostgreSQL", databaseLayer("public", "postgresql://127.0.0.1:1/auth")],
	])("refuses a session cache in front of %s", async (_, database) => {
		const outcome = await Effect.runPromiseExit(
			Effect.void.pipe(
				Effect.provide(
					createAuthServerLayer({
						database,
						baseUrl: BASE_URL,
						secondaryStorage: Layer.succeed(SecondaryStorage, {
							get: () => Effect.succeed(null),
							set: () => Effect.void,
							delete: () => Effect.void,
							getAndDelete: () => Effect.succeed(null),
							increment: () => Effect.succeed(1),
						}),
					}),
				),
			),
		);
		expect(Exit.isFailure(outcome)).toBe(true);
		expect(String(outcome)).toContain("SecondaryStorage before the database");
	});
});

describe.skipIf(!LIVE_URL)(
	"createPostgresBetterAuthDatabaseLayer — live",
	() => {
		let admin: pg.Pool;
		let schema: string;

		const proxiedLayer = (url: string) =>
			createPostgresBetterAuthDatabaseLayer({
				connectionString: Redacted.make(url),
				schema,
				connectTimeoutMs: 500,
				queryTimeoutMs: 500,
			});

		beforeAll(() => {
			admin = new pg.Pool({ connectionString: LIVE_URL, max: 2 });
		});

		afterAll(() => admin?.end());

		beforeEach(async () => {
			schema = `hobo "auth" ${randomUUID().slice(0, 8)}`;
			await admin.query(`CREATE SCHEMA ${pg.escapeIdentifier(schema)}`);
			await Effect.runPromise(
				runHoboBetterAuthMigrations().pipe(
					Effect.provide(
						Layer.mergeAll(
							databaseLayer(schema),
							buildConfigLayer({ baseUrl: BASE_URL }),
							RuntimeContext.phantom,
						),
					),
				),
			);
		});

		afterEach(async () => {
			await admin.query(
				`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`,
			);
		});

		it("keeps a session across a restart and shares sign-out with a second box", async () => {
			const cookie = await onBox(databaseLayer(schema), signUp);
			expect(await onBox(databaseLayer(schema), me(cookie))).toEqual({
				status: 200,
				email: "postgres@hobo.test",
			});
			await onBox(
				databaseLayer(schema),
				Effect.gen(function* () {
					expect((yield* me(cookie)).status).toBe(200);
					const other = yield* Effect.promise(() =>
						onBox(databaseLayer(schema), signOut(cookie)),
					);
					expect(other).toBe(200);
					expect((yield* me(cookie)).status).toBe(401);
				}),
			);
		});

		it("keeps serving after the server drops its idle connections", async () => {
			const box = `hobo-${randomUUID()}`;
			const url = new URL(LIVE_URL ?? "");
			url.searchParams.set("application_name", box);
			await onBox(
				databaseLayer(schema, url.toString()),
				Effect.gen(function* () {
					const cookie = yield* signUp;
					const dropped = yield* Effect.promise(() =>
						admin.query(
							"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1",
							[box],
						),
					);
					expect(dropped.rowCount).toBeGreaterThan(0);
					yield* Effect.sleep("200 millis");
					expect((yield* me(cookie)).status).toBe(200);
				}),
			);
		});

		it("survives losing the connection a transaction is using", async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { migrate } = yield* Database;
					if (migrate === undefined) throw new Error("no connection");
					const pool = yield* yield* migrate.connect;
					if (!(pool instanceof pg.Pool)) throw new Error("not a pool");
					yield* Effect.promise(async () => {
						const client = await pool.connect();
						await client.query("BEGIN");
						const { rows } = await client.query(
							"SELECT pg_backend_pid() AS pid",
						);
						await admin.query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
						await new Promise((resolve) => setTimeout(resolve, 200));
						await expect(client.query("COMMIT")).rejects.toThrow();
						client.release(true);
						expect((await pool.query("SELECT 1")).rowCount).toBe(1);
					});
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.mergeAll(databaseLayer(schema), RuntimeContext.phantom),
					),
				),
			);
		});

		it("answers 503 to a silent server, then recovers on a new connection", async () => {
			const proxy = await stallingProxy();
			try {
				await onBox(
					proxiedLayer(proxy.url),
					Effect.gen(function* () {
						const cookie = yield* signUp;
						proxy.stall();
						expect((yield* me(cookie)).status).toBe(503);
						expect((yield* me(cookie)).status).toBe(200);
					}),
				);
			} finally {
				await proxy.close();
			}
		}, 15_000);

		it("does not reuse a connection whose delayed begin arrives later", async () => {
			const proxy = await stallingProxy();
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { runtime } = yield* Database;
						const input = yield* runtime;
						if (!("dialect" in input)) throw new Error("no dialect");
						const db = new Kysely<Record<string, never>>({
							dialect: input.dialect,
						});
						yield* Effect.promise(async () => {
							await sql`SELECT 1`.execute(db);
							proxy.stall();
							await expect(
								db.transaction().execute((tx) => sql`SELECT 1`.execute(tx)),
							).rejects.toThrow();
							proxy.resume();
							await sql`CREATE TABLE "written" ("id" integer)`.execute(db);
							const seen = await admin.query("SELECT to_regclass($1) AS name", [
								`${pg.escapeIdentifier(schema)}.written`,
							]);
							expect(seen.rows[0].name).not.toBeNull();
						});
					}).pipe(
						Effect.scoped,
						Effect.provide(
							Layer.mergeAll(proxiedLayer(proxy.url), RuntimeContext.phantom),
						),
					),
				);
			} finally {
				await proxy.close();
			}
		}, 15_000);

		it("does not report a sign-out that left the session working", async () => {
			const locker = await admin.connect();
			try {
				await onBox(
					createPostgresBetterAuthDatabaseLayer({
						connectionString: Redacted.make(LIVE_URL ?? ""),
						schema,
						queryTimeoutMs: 500,
					}),
					Effect.gen(function* () {
						const cookie = yield* signUp;
						yield* Effect.promise(async () => {
							await locker.query("BEGIN");
							await locker.query(
								`SELECT 1 FROM ${pg.escapeIdentifier(schema)}."session" FOR UPDATE`,
							);
						});
						expect(yield* signOut(cookie)).toBe(503);
						yield* Effect.promise(() => locker.query("ROLLBACK"));
						expect(yield* signOut(cookie, { callbackURL: 5 })).toBe(400);
						expect(yield* signOut(cookie)).toBe(200);
						expect((yield* me(cookie)).status).toBe(401);
					}),
				);
			} finally {
				locker.release(true);
			}
		});

		it("leaves nothing behind when a sign-up fails halfway", async () => {
			const locker = await admin.connect();
			try {
				await onBox(
					createPostgresBetterAuthDatabaseLayer({
						connectionString: Redacted.make(LIVE_URL ?? ""),
						schema,
						queryTimeoutMs: 500,
					}),
					Effect.gen(function* () {
						yield* Effect.promise(async () => {
							await locker.query("BEGIN");
							await locker.query(
								`LOCK TABLE ${pg.escapeIdentifier(schema)}."account" IN EXCLUSIVE MODE`,
							);
						});
						const interrupted = yield* Effect.exit(signUp);
						expect(Exit.isFailure(interrupted)).toBe(true);
						yield* Effect.promise(() => locker.query("ROLLBACK"));
						expect((yield* me(yield* signUp)).status).toBe(200);
					}),
				);
			} finally {
				locker.release(true);
			}
		});

		it("keeps checking sessions during a burst of sign-ups", async () => {
			await onBox(
				createPostgresBetterAuthDatabaseLayer({
					connectionString: Redacted.make(LIVE_URL ?? ""),
					schema,
					maxConnections: 5,
					connectTimeoutMs: 300,
				}),
				Effect.gen(function* () {
					const cookie = yield* signUp;
					const burst = yield* Effect.forkChild(
						Effect.forEach(
							Array.from({ length: 40 }, (_, index) => index),
							(index) => requestSignUp(`burst-${index}@hobo.test`),
							{ concurrency: "unbounded" },
						),
					);
					yield* Effect.sleep("150 millis");
					expect((yield* me(cookie)).status).toBe(200);
					const outcomes = yield* Fiber.join(burst);
					const statuses = new Set(outcomes.map(({ status }) => status));
					expect(statuses).toEqual(new Set([200, 503]));
					yield* signUpAs("after-burst@hobo.test");
				}),
			);
		}, 60_000);

		it("closes its connection after giving up on a silent server", async () => {
			const proxy = await stallingProxy({ silentAfterLogin: true });
			try {
				await verify(proxiedLayer(proxy.url));
				await expect
					.poll(() => proxy.openClients(), { timeout: 3_000 })
					.toBe(0);
			} finally {
				await proxy.close();
			}
		}, 15_000);

		it("closes idle connections to a server that went silent", async () => {
			const proxy = await stallingProxy();
			try {
				await onBox(
					proxiedLayer(proxy.url),
					Effect.gen(function* () {
						yield* signUp;
						proxy.goQuiet();
					}),
				);
				await expect
					.poll(() => proxy.openClients(), { timeout: 3_000 })
					.toBe(0);
			} finally {
				await proxy.close();
			}
		}, 15_000);

		it("gives up on a schema check when the server goes silent", async () => {
			const proxy = await stallingProxy({ silentAfterLogin: true });
			try {
				const outcome = await verify(proxiedLayer(proxy.url));
				expect(JSON.stringify(outcome)).toContain("BetterAuthMigrationError");
			} finally {
				await proxy.close();
			}
		});

		it("lets a migration outlast the query limit", async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { migrate } = yield* Database;
					if (migrate === undefined) throw new Error("no connection");
					const pool = yield* yield* migrate.connect;
					if (!(pool instanceof pg.Pool)) throw new Error("not a pool");
					yield* Effect.promise(() => pool.query("SELECT pg_sleep(0.6)"));
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.mergeAll(
							createPostgresBetterAuthDatabaseLayer({
								connectionString: Redacted.make(LIVE_URL ?? ""),
								schema,
								queryTimeoutMs: 200,
							}),
							RuntimeContext.phantom,
						),
					),
				),
			);
		});

		it("answers 503 while the store refuses its queries", async () => {
			await onBox(
				databaseLayer(schema),
				Effect.gen(function* () {
					const cookie = yield* signUp;
					yield* Effect.promise(() =>
						admin.query(
							`ALTER TABLE ${pg.escapeIdentifier(schema)}."session" RENAME TO "gone"`,
						),
					);
					expect((yield* me(cookie)).status).toBe(503);
				}),
			);
		});

		it("checks the named schema and nothing else", async () => {
			expect(Exit.isSuccess(await verify(databaseLayer(schema)))).toBe(true);
			const missing = await verify(databaseLayer(`${schema} missing`));
			expect(JSON.stringify(missing)).toContain("BetterAuthMigrationError");

			const role = `hobo_auth_${randomUUID().slice(0, 8)}`;
			await admin.query(`CREATE ROLE ${pg.escapeIdentifier(role)}`);
			try {
				const url = new URL(LIVE_URL ?? "");
				url.searchParams.set("options", `-c role=${role}`);
				const barred = await verify(databaseLayer(schema, url.toString()));
				expect(JSON.stringify(barred)).toContain("BetterAuthMigrationError");
			} finally {
				await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`);
			}
		});
	},
);
