import { randomUUID } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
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
	createMemorySecondaryStorageLayer,
	createPostgresBetterAuthDatabaseLayer,
	createSqliteSecondaryStorageLayer,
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

const LIVE_URL = process.env.HOBO_TEST_POSTGRES_URL;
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

const signUp = Effect.gen(function* () {
	const client = yield* HttpClient.HttpClient;
	const response = yield* client.execute(
		HttpClientRequest.post("/api/auth/sign-up/email").pipe(
			HttpClientRequest.setHeader("origin", BASE_URL),
			HttpClientRequest.bodyJsonUnsafe({
				email: "postgres@hobo.test",
				password: "synthetic-fixture-password",
				name: "Postgres Owner",
			}),
		),
	);
	expect(response.status).toBe(200);
	return extractCookieHeader(response.headers);
});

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

const signOut = (cookie: string) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient;
		const response = yield* client.execute(
			HttpClientRequest.post("/api/auth/sign-out").pipe(
				HttpClientRequest.setHeader("origin", BASE_URL),
				HttpClientRequest.setHeader("cookie", cookie),
				HttpClientRequest.bodyJsonUnsafe({}),
			),
		);
		return response.status;
	});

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

	it.each([
		["memory", createMemorySecondaryStorageLayer().layer],
		["SQLite", createSqliteSecondaryStorageLayer(":memory:")],
	])("refuses a host-local %s session cache", async (_, secondaryStorage) => {
		const outcome = await Effect.runPromiseExit(
			Effect.void.pipe(
				Effect.provide(
					createAuthServerLayer({
						database: databaseLayer("public", "postgresql://127.0.0.1:1/auth"),
						baseUrl: BASE_URL,
						secondaryStorage,
					}),
				),
			),
		);
		expect(Exit.isFailure(outcome)).toBe(true);
		expect(String(outcome)).toContain("host-local SecondaryStorage");
	});
});

describe.skipIf(!LIVE_URL)(
	"createPostgresBetterAuthDatabaseLayer — live",
	() => {
		let admin: pg.Pool;
		let schema: string;

		beforeAll(() => {
			admin = new pg.Pool({ connectionString: LIVE_URL, max: 1 });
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

		it("answers 503 and still shuts down when the server goes silent", async () => {
			const target = new URL(LIVE_URL ?? "");
			const sockets: Socket[] = [];
			let silent = false;
			const proxy = createServer((inbound) => {
				const outbound = connect(Number(target.port), target.hostname);
				sockets.push(inbound, outbound);
				inbound.on("error", () => {});
				outbound.on("error", () => {});
				inbound.on("data", (data) => silent || outbound.write(data));
				outbound.on("data", (data) => silent || inbound.write(data));
			});
			await new Promise<void>((resolve) =>
				proxy.listen(0, "127.0.0.1", resolve),
			);
			const address = proxy.address();
			if (address === null || !(address instanceof Object)) {
				throw new Error("proxy has no port");
			}
			const url = new URL(target);
			url.hostname = "127.0.0.1";
			url.port = String(address.port);
			try {
				await onBox(
					createPostgresBetterAuthDatabaseLayer({
						connectionString: Redacted.make(url.toString()),
						schema,
						connectTimeoutMs: 500,
						queryTimeoutMs: 500,
					}),
					Effect.gen(function* () {
						const cookie = yield* signUp;
						silent = true;
						expect((yield* me(cookie)).status).toBe(503);
					}),
				);
			} finally {
				for (const socket of sockets) socket.destroy();
				await new Promise((resolve) => proxy.close(resolve));
			}
		}, 15_000);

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
