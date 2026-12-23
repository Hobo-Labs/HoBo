import pg from "pg";
import { expect, it, vi } from "vitest";
import {
	createPgPool,
	createPostgresTenantKeyStore,
	type PgPoolLike,
	type PostgresTenantKeyStore,
	parsePostgresStoreConfig,
} from "../src/index.js";
import {
	adminQuery,
	collect,
	describeLive,
	freshSchema,
	POSTGRES_URL,
	T0,
} from "./support/live.js";

const SUBJECT = "a".repeat(64);

async function replicas(
	run: (
		stores: readonly [PostgresTenantKeyStore, PostgresTenantKeyStore],
		schema: string,
	) => Promise<void>,
	statementTimeoutMs = 5_000,
): Promise<void> {
	const schema = freshSchema();
	const pools: PgPoolLike[] = [];
	const open = () => {
		const pool = createPgPool(
			parsePostgresStoreConfig({
				connectionString: POSTGRES_URL,
				schema,
				statementTimeoutMs,
			}),
		);
		pools.push(pool);
		return createPostgresTenantKeyStore({ pool, schema, now: () => T0 });
	};
	try {
		await run([open(), open()], schema);
	} finally {
		await Promise.all(pools.map((pool) => pool.end()));
	}
}

describeLive("tenant key store", () => {
	it("mints one key when replicas race, and never again after a shred", async () => {
		await replicas(async ([a, b], schema) => {
			const scope = { tenant: "acme", subject: SUBJECT };
			const minted = await Promise.all(
				[a, b, a, b].map((store, index) =>
					store.mint(scope, { keyId: `k${index}`, wrapped: `w${index}` }),
				),
			);
			expect(new Set(minted.map((key) => JSON.stringify(key))).size).toBe(1);
			expect(await b.find(scope)).toEqual(minted[0]);

			const tombstone = { ...scope, statement: "request:1", shreddedAt: T0 };
			expect(await a.shred(tombstone)).toEqual(tombstone);
			expect(await b.shred({ ...tombstone, statement: "request:2" })).toEqual(
				tombstone,
			);
			const gone = { state: "shredded", tombstone };
			expect(await b.find(scope)).toEqual(gone);
			expect(await b.mint(scope, { keyId: "k9", wrapped: "w9" })).toEqual(gone);
			expect(await adminQuery(`SELECT * FROM "${schema}".keys`)).toEqual([]);
			await expect(
				adminQuery(`DELETE FROM "${schema}".tombstones`),
			).rejects.toThrow(/permanent/);
			await expect(
				adminQuery(`TRUNCATE "${schema}".tombstones`),
			).rejects.toThrow(/permanent/);
			await expect(
				adminQuery(
					`INSERT INTO "${schema}".keys VALUES ('acme', $1, 'k', 'w', $2)`,
					[SUBJECT, T0],
				),
			).rejects.toThrow(/cannot return/);
		});
	});

	it("shreds every key of one tenant and none of another", async () => {
		await replicas(async ([a, b]) => {
			for (const tenant of ["acme", "globex"]) {
				await a.mint({ tenant }, { keyId: tenant, wrapped: "w" });
				await a.mint(
					{ tenant, subject: SUBJECT },
					{ keyId: `${tenant}-person`, wrapped: "w" },
				);
			}
			const tombstone = {
				tenant: "acme",
				statement: "waiver:asked",
				shreddedAt: T0,
			};
			await a.shred(tombstone);
			for (const scope of [
				{ tenant: "acme" },
				{ tenant: "acme", subject: SUBJECT },
				{ tenant: "acme", subject: "never minted" },
			])
				expect(await b.find(scope)).toEqual({ state: "shredded", tombstone });
			expect(
				await b.find({ tenant: "globex", subject: SUBJECT }),
			).toMatchObject({ state: "live", keyId: "globex-person" });
			expect(await collect(b.tombstones())).toEqual([tombstone]);
		});
	});

	it("confirms a shred even when the table cannot be vacuumed", async () => {
		await replicas(async ([a, b], schema) => {
			const scope = { tenant: "acme", subject: SUBJECT };
			await a.mint(scope, { keyId: "k", wrapped: "w" });
			const reader = new pg.Client({ connectionString: POSTGRES_URL });
			await reader.connect();
			try {
				await reader.query("BEGIN");
				await reader.query(
					`LOCK TABLE "${schema}".keys IN SHARE UPDATE EXCLUSIVE MODE`,
				);
				const tombstone = { ...scope, statement: "request:1", shreddedAt: T0 };
				expect(await a.shred(tombstone)).toEqual(tombstone);
				expect(await b.find(scope)).toEqual({ state: "shredded", tombstone });
			} finally {
				await reader.end();
			}
		}, 500);
	});

	it("reports a dropped connection to the caller only", async () => {
		await replicas(async ([a], schema) => {
			await a.ready();
			const holder = new pg.Client({ connectionString: POSTGRES_URL });
			await holder.connect();
			try {
				await holder.query("BEGIN");
				await holder.query(
					`LOCK TABLE "${schema}".keys IN ACCESS EXCLUSIVE MODE`,
				);
				const minted = expect(
					a.mint({ tenant: "acme" }, { keyId: "k", wrapped: "w" }),
				).rejects.toMatchObject({ failure: "unavailable" });
				await vi.waitFor(async () => {
					const killed = await adminQuery(
						`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
						WHERE wait_event_type = 'Lock' AND query LIKE '%${schema}%'`,
					);
					expect(killed).toHaveLength(1);
				});
				await minted;
			} finally {
				await holder.end();
			}
			expect(
				await a.mint({ tenant: "acme" }, { keyId: "k", wrapped: "w" }),
			).toMatchObject({ state: "live" });
		});
	});

	it("keeps the first closure of a tenant", async () => {
		await replicas(async ([a, b]) => {
			const closed = { tenant: "acme", closedAt: T0 };
			await a.close(closed);
			expect(
				await b.close({ tenant: "acme", closedAt: "2027-01-01T00:00:00.000Z" }),
			).toEqual(closed);
			expect(await b.closure("globex")).toBeUndefined();
			expect(await collect(b.closures())).toEqual([closed]);
		});
	});
});
