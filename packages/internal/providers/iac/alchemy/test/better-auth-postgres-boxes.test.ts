import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { planBetterAuthBundle } from "@hobo/packs-better-auth";
import { getMigrations } from "better-auth/db/migration";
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
import { parseBetterAuthHostDotEnv } from "./better-auth-host-harness.js";
import {
	betterAuthClient,
	betterAuthOptions,
	migrateBetterAuthPostgresStore,
} from "./better-auth-runtime.js";

const LIVE_URL = process.env.HOBO_TEST_POSTGRES_URL;
const SYNTHETIC_SIGNING =
	"synthetic-better-auth-signing-secret-0123456789abcdef0123456789ab";
const SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);
const BOX = fileURLToPath(
	new URL("./better-auth-box-process.ts", import.meta.url),
);
const inputs = parseBetterAuthHostDotEnv();
const bundlePlan = planBetterAuthBundle(inputs.configInput, inputs.portsInput);

describe.skipIf(!LIVE_URL)(
	"Better Auth boxes as separate processes on PostgreSQL",
	() => {
		let pool: pg.Pool;
		let namespace: string;
		const boxes: ChildProcess[] = [];

		const startBox = async (secret = SYNTHETIC_SIGNING) => {
			const child = spawn(
				process.execPath,
				["--experimental-transform-types", "--import", SOURCE_LOADER, BOX],
				{ stdio: ["pipe", "pipe", "inherit"] },
			);
			boxes.push(child);
			child.stdin.end(
				`${JSON.stringify({ url: LIVE_URL, namespace, secret })}\n`,
			);
			const [line] = await Promise.race([
				once(createInterface({ input: child.stdout }), "line"),
				once(child, "exit").then(([code]) => {
					throw new Error(`the box exited with ${code}`);
				}),
			]);
			const { port } = JSON.parse(line);
			return {
				pid: child.pid,
				...betterAuthClient(bundlePlan, (request) => {
					const target = new URL(request.url);
					return fetch(
						new Request(
							`http://127.0.0.1:${port}${target.pathname}${target.search}`,
							request,
						),
					);
				}),
				async kill() {
					const exited = once(child, "exit");
					child.kill("SIGKILL");
					await exited;
				},
			};
		};

		beforeAll(() => {
			pool = new pg.Pool({ connectionString: LIVE_URL, max: 3 });
		});

		afterAll(() => pool?.end());

		beforeEach(async () => {
			namespace = `hobo_boxes_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
			const migration = await migrateBetterAuthPostgresStore(
				pool,
				namespace,
				bundlePlan,
			);
			expect(migration.status).toBe("completed");
		});

		afterEach(async () => {
			for (const box of boxes.splice(0)) box.kill("SIGKILL");
			await pool.query(
				`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(namespace)} CASCADE`,
			);
		});

		it("keeps a session after the box that issued it is killed", async () => {
			const before = await startBox();
			const cookie = await before.signUp("restart@example.test");
			const signedIn = await before.session(cookie);
			expect(signedIn?.user.email).toBe("restart@example.test");
			await before.kill();

			const after = await startBox();
			expect(after.pid).not.toBe(before.pid);
			expect(await after.session(cookie)).toEqual(signedIn);
			expect(await after.session("")).toBeNull();
		}, 60_000);

		it("shares sign-in and sign-out between two running boxes", async () => {
			const [boxA, boxB] = await Promise.all([startBox(), startBox()]);
			expect(boxA.pid).not.toBe(boxB.pid);
			const cookie = await boxA.signUp("cross-box@example.test");
			expect((await boxB.session(cookie))?.user.email).toBe(
				"cross-box@example.test",
			);
			expect(await boxB.signOut(cookie)).toBe(200);
			expect(await boxA.session(cookie)).toBeNull();
		}, 60_000);

		it("rejects a cookie signed with another box's secret", async () => {
			const [box, stranger] = await Promise.all([
				startBox(),
				startBox(
					"synthetic-rotated-better-auth-secret-0123456789abcdef0123456789ab",
				),
			]);
			const cookie = await box.signUp("rotation@example.test");
			expect(await stranger.session(cookie)).toBeNull();
		}, 60_000);

		it("leaves Better Auth's own migrator nothing to do", async () => {
			const scoped = new pg.Pool({
				connectionString: LIVE_URL,
				max: 1,
				options: `-c search_path=${namespace}`,
			});
			try {
				const pending = await getMigrations(
					betterAuthOptions(scoped, bundlePlan, SYNTHETIC_SIGNING),
				);
				expect(pending.toBeCreated).toEqual([]);
				expect(pending.toBeAdded).toEqual([]);
				expect(pending.toBeAddedIndexes).toEqual([]);
				expect(pending.schemaProblems).toEqual([]);
			} finally {
				await scoped.end();
			}
		});
	},
);
