import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@hobo/core/sqlite";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import { Kysely, sql } from "kysely";
import { afterEach, describe, expect, it } from "vitest";
import {
	BetterAuthMemory,
	createNodeSqliteBetterAuthDatabaseLayer,
	RuntimeContext,
	runHoboBetterAuthMigrations,
	verifyHoboBetterAuthSchema,
} from "../src/alchemy/index.js";
import { NodeSqliteDialect } from "../src/alchemy/node-sqlite-dialect.js";
import {
	buildConfigLayer,
	createAuthServerLayer as createServerLayer,
	decodeMeResponse,
	extractCookieHeader,
} from "./auth-server.js";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function createAuthServerLayer({
	dbPath,
	...options
}: Omit<Parameters<typeof createServerLayer>[0], "database"> & {
	readonly dbPath: string;
}) {
	return createServerLayer({
		...options,
		database: createNodeSqliteBetterAuthDatabaseLayer(dbPath),
	});
}

describe("Alchemy Better Auth runtime, SQLite restart durability, cross-box reuse", () => {
	it("persists Better Auth sessions in node:sqlite across HoBo server restarts using brokered owner://HOBO_AUTH_SECRET", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-better-auth-restart-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "auth.sqlite");
		const baseUrl = "http://127.0.0.1";

		const migrationOutcome = await Effect.runPromise(
			runHoboBetterAuthMigrations({ id: "HoboAuthTest" }).pipe(
				Effect.provide(
					Layer.mergeAll(
						createNodeSqliteBetterAuthDatabaseLayer(dbPath),
						buildConfigLayer({ baseUrl }),
						RuntimeContext.phantom,
					),
				),
			),
		);
		expect(migrationOutcome.applied).toBe(true);
		expect(migrationOutcome.signingKeyFingerprint).toMatch(
			/^sha256:[0-9a-f]{64}$/u,
		);

		const firstRun = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* HttpClient.HttpClient;
				const anonProtected = yield* client.execute(
					HttpClientRequest.get("/api/me"),
				);
				const signUpRes = yield* client.execute(
					HttpClientRequest.post("/api/auth/sign-up/email").pipe(
						HttpClientRequest.setHeader("origin", baseUrl),
						HttpClientRequest.bodyJsonUnsafe({
							email: "owner@hobo.test",
							password: "hobo-strong-test-password-123!",
							name: "HoBo Owner",
						}),
					),
				);
				const cookie = extractCookieHeader(signUpRes.headers);
				const meBeforeRestart = yield* client.execute(
					HttpClientRequest.get("/api/me").pipe(
						HttpClientRequest.setHeader("cookie", cookie),
					),
				);
				const meBody = decodeMeResponse(yield* meBeforeRestart.json);
				return {
					anonStatus: anonProtected.status,
					signUpStatus: signUpRes.status,
					cookie,
					meStatus: meBeforeRestart.status,
					meBody,
				};
			}).pipe(
				Effect.scoped,
				Effect.provide(createAuthServerLayer({ dbPath, baseUrl })),
			),
		);

		expect(firstRun.anonStatus).toBe(401);
		expect(firstRun.signUpStatus).toBe(200);
		expect(firstRun.cookie.length).toBeGreaterThan(0);
		expect(firstRun.meStatus).toBe(200);
		expect(firstRun.meBody.email).toBe("owner@hobo.test");

		const afterRestart = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* HttpClient.HttpClient;
				const meAfterRestart = yield* client.execute(
					HttpClientRequest.get("/api/me").pipe(
						HttpClientRequest.setHeader("cookie", firstRun.cookie),
					),
				);
				const meBody = decodeMeResponse(yield* meAfterRestart.json);
				return { status: meAfterRestart.status, meBody };
			}).pipe(
				Effect.scoped,
				Effect.provide(createAuthServerLayer({ dbPath, baseUrl })),
			),
		);

		expect(afterRestart.status).toBe(200);
		expect(afterRestart.meBody.userId).toBe(firstRun.meBody.userId);
		expect(afterRestart.meBody.sessionId).toBe(firstRun.meBody.sessionId);

		const rotatedSecretRestart = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* HttpClient.HttpClient;
				const me = yield* client.execute(
					HttpClientRequest.get("/api/me").pipe(
						HttpClientRequest.setHeader("cookie", firstRun.cookie),
					),
				);
				return me.status;
			}).pipe(
				Effect.scoped,
				Effect.provide(
					createAuthServerLayer({
						dbPath,
						baseUrl,
						signingSecret:
							"different-rotated-signing-secret-invalidates-old-cookies-32!",
					}),
				),
			),
		);
		expect(rotatedSecretRestart).toBe(401);
	});

	it("reuses sessions across a second box sharing SQLite + brokered secret, and propagates sign-out", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-better-auth-cross-box-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "shared-auth.sqlite");
		const baseUrl = "http://127.0.0.1";

		await Effect.runPromise(
			runHoboBetterAuthMigrations({ id: "HoboAuthTest" }).pipe(
				Effect.provide(
					Layer.mergeAll(
						createNodeSqliteBetterAuthDatabaseLayer(dbPath),
						buildConfigLayer({ baseUrl }),
						RuntimeContext.phantom,
					),
				),
			),
		);

		const boxAServer = createAuthServerLayer({
			dbPath,
			baseUrl,
		});
		const boxBServer = createAuthServerLayer({
			dbPath,
			baseUrl,
		});

		const signedInOnBoxA = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* HttpClient.HttpClient;
				const signUpRes = yield* client.execute(
					HttpClientRequest.post("/api/auth/sign-up/email").pipe(
						HttpClientRequest.setHeader("origin", baseUrl),
						HttpClientRequest.bodyJsonUnsafe({
							email: "multibox@hobo.test",
							password: "multibox-strong-password-456!",
							name: "MultiBox Owner",
						}),
					),
				);
				return {
					status: signUpRes.status,
					cookie: extractCookieHeader(signUpRes.headers),
				};
			}).pipe(Effect.scoped, Effect.provide(boxAServer)),
		);
		expect(signedInOnBoxA.status).toBe(200);

		const boxBAuthorized = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* HttpClient.HttpClient;
				const res = yield* client.execute(
					HttpClientRequest.get("/api/me").pipe(
						HttpClientRequest.setHeader("cookie", signedInOnBoxA.cookie),
					),
				);
				const body = decodeMeResponse(yield* res.json);
				return { status: res.status, email: body.email };
			}).pipe(Effect.scoped, Effect.provide(boxBServer)),
		);
		expect(boxBAuthorized.status).toBe(200);
		expect(boxBAuthorized.email).toBe("multibox@hobo.test");

		const signOutOnBoxA = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* HttpClient.HttpClient;
				const res = yield* client.execute(
					HttpClientRequest.post("/api/auth/sign-out").pipe(
						HttpClientRequest.setHeader("origin", baseUrl),
						HttpClientRequest.setHeader("cookie", signedInOnBoxA.cookie),
						HttpClientRequest.bodyJsonUnsafe({}),
					),
				);
				return res.status;
			}).pipe(Effect.scoped, Effect.provide(boxAServer)),
		);
		expect(signOutOnBoxA).toBe(200);

		const boxBAfterSignOut = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* HttpClient.HttpClient;
				const res = yield* client.execute(
					HttpClientRequest.get("/api/me").pipe(
						HttpClientRequest.setHeader("cookie", signedInOnBoxA.cookie),
					),
				);
				return res.status;
			}).pipe(Effect.scoped, Effect.provide(boxBServer)),
		);
		expect(boxBAfterSignOut).toBe(401);
	});

	it("returns HTTP 503 when Better Auth session storage is unavailable (distinguishing 401 vs 503)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-better-auth-outage-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "auth-outage.sqlite");
		const baseUrl = "http://127.0.0.1";

		await Effect.runPromise(
			runHoboBetterAuthMigrations({ id: "HoboAuthTest" }).pipe(
				Effect.provide(
					Layer.mergeAll(
						createNodeSqliteBetterAuthDatabaseLayer(dbPath),
						buildConfigLayer({ baseUrl }),
						RuntimeContext.phantom,
					),
				),
			),
		);

		const serverLayer = createAuthServerLayer({
			dbPath,
			baseUrl,
		});

		const statusOnOutage = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* HttpClient.HttpClient;
				const signUpRes = yield* client.execute(
					HttpClientRequest.post("/api/auth/sign-up/email").pipe(
						HttpClientRequest.setHeader("origin", baseUrl),
						HttpClientRequest.bodyJsonUnsafe({
							email: "outage@hobo.test",
							password: "outage-strong-password-789!",
							name: "Outage Test",
						}),
					),
				);
				const cookie = extractCookieHeader(signUpRes.headers);
				const db = openSqlite(dbPath);
				db.exec('ALTER TABLE "session" RENAME TO "session_gone"');
				db.close();
				const res = yield* client.execute(
					HttpClientRequest.get("/api/me").pipe(
						HttpClientRequest.setHeader("cookie", cookie),
					),
				);
				return res.status;
			}).pipe(Effect.scoped, Effect.provide(serverLayer)),
		);

		expect(statusOnOutage).toBe(503);
	});

	it("serializes concurrent Kysely transactions across NodeSqliteDialect connection leases and closes cleanly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-node-sqlite-tx-"));
		tempDirs.push(dir);
		const dialect = new NodeSqliteDialect(join(dir, "tx.sqlite"));
		const db = new Kysely<Record<string, never>>({ dialect });

		await sql`CREATE TABLE tx_events (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL)`.execute(
			db,
		);

		const order: string[] = [];
		await Promise.all([
			db.transaction().execute(async (trx) => {
				order.push("tx1:start");
				await sql`INSERT INTO tx_events (label) VALUES (${"tx1"})`.execute(trx);
				await Promise.resolve();
				order.push("tx1:end");
			}),
			db.transaction().execute(async (trx) => {
				order.push("tx2:start");
				await sql`INSERT INTO tx_events (label) VALUES (${"tx2"})`.execute(trx);
				await Promise.resolve();
				order.push("tx2:end");
			}),
		]);

		expect(order).toEqual(["tx1:start", "tx1:end", "tx2:start", "tx2:end"]);
		const rows = await sql<{
			label: string;
		}>`SELECT label FROM tx_events ORDER BY id`.execute(db);
		expect(rows.rows.map((row) => row.label)).toEqual(["tx1", "tx2"]);

		await dialect.close();
	});

	describe("verifyHoboBetterAuthSchema", () => {
		const openStore = () => {
			const dir = mkdtempSync(join(tmpdir(), "hobo-better-auth-schema-"));
			tempDirs.push(dir);
			const dbPath = join(dir, "auth.sqlite");
			const services = Layer.mergeAll(
				createNodeSqliteBetterAuthDatabaseLayer(dbPath),
				buildConfigLayer({ baseUrl: "http://127.0.0.1" }),
				RuntimeContext.phantom,
			);
			const query = (statement: string) => {
				const db = openSqlite(dbPath);
				try {
					return db.prepare(statement).all();
				} finally {
					db.close();
				}
			};
			return {
				migrate: () =>
					Effect.runPromise(
						runHoboBetterAuthMigrations().pipe(Effect.provide(services)),
					),
				verify: () =>
					Effect.runPromise(
						verifyHoboBetterAuthSchema().pipe(Effect.provide(services)),
					),
				query,
			};
		};

		it("refuses an empty store and leaves it empty", async () => {
			const store = openStore();
			await expect(store.verify()).rejects.toThrow(
				/missing schema.*create table "user"/su,
			);
			expect(store.query("SELECT name FROM sqlite_master")).toEqual([]);
		});

		it("accepts a migrated store and reports the signing key fingerprint", async () => {
			const store = openStore();
			await store.migrate();
			expect((await store.verify()).signingKeyFingerprint).toMatch(
				/^sha256:[0-9a-f]{64}$/u,
			);
		});

		it("refuses a store with a missing column", async () => {
			const store = openStore();
			await store.migrate();
			store.query(`ALTER TABLE "session" DROP COLUMN "userAgent"`);
			await expect(store.verify()).rejects.toThrow(
				/missing schema.*userAgent/su,
			);
		});

		it("names a missing required column on a populated store", async () => {
			const store = openStore();
			await store.migrate();
			store.query(
				`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ('u1', 'Ada', 'ada@example.test', 0, '2026-01-01', '2026-01-01')`,
			);
			store.query(`ALTER TABLE "user" DROP COLUMN "name"`);
			await expect(store.verify()).rejects.toThrow(/does not fit.*name/su);
		});

		it("refuses a required column Better Auth never writes", async () => {
			const store = openStore();
			await store.migrate();
			store.query(`DROP TABLE "verification"`);
			store.query(
				`CREATE TABLE "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null, "tenant" text not null)`,
			);
			await expect(store.verify()).rejects.toThrow(/tenant/u);
		});

		it("refuses a database that cannot be inspected", async () => {
			await expect(
				Effect.runPromise(
					verifyHoboBetterAuthSchema().pipe(
						Effect.provide(
							Layer.mergeAll(
								BetterAuthMemory(),
								buildConfigLayer({ baseUrl: "http://127.0.0.1" }),
								RuntimeContext.phantom,
							),
						),
					),
				),
			).rejects.toThrow(/cannot be inspected/u);
		});
	});

	it("issues Secure, HttpOnly, SameSite=Lax session cookies for an HTTPS issuer", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-better-auth-cookie-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "auth.sqlite");
		const baseUrl = "https://auth.example.test";
		await Effect.runPromise(
			runHoboBetterAuthMigrations().pipe(
				Effect.provide(
					Layer.mergeAll(
						createNodeSqliteBetterAuthDatabaseLayer(dbPath),
						buildConfigLayer({ baseUrl, trustedOrigins: baseUrl }),
						RuntimeContext.phantom,
					),
				),
			),
		);
		const cookies = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* HttpClient.HttpClient;
				const response = yield* client.execute(
					HttpClientRequest.post("/api/auth/sign-up/email").pipe(
						HttpClientRequest.setHeader("origin", baseUrl),
						HttpClientRequest.bodyJsonUnsafe({
							email: "cookie@hobo.test",
							password: "cookie-strong-password-321!",
							name: "Cookie Owner",
						}),
					),
				);
				return response.headers["set-cookie"] ?? "";
			}).pipe(
				Effect.scoped,
				Effect.provide(
					createAuthServerLayer({ dbPath, baseUrl, trustedOrigins: baseUrl }),
				),
			),
		);
		expect(cookies).toMatch(/^__Secure-better-auth\.session_token=/u);
		expect(cookies).toMatch(/; Secure/iu);
		expect(cookies).toMatch(/; HttpOnly/iu);
		expect(cookies).toMatch(/; SameSite=Lax/iu);
	});
});
