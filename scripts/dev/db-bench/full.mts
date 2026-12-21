import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import pg from "pg";
import { from as copyFrom } from "pg-copy-streams";
import postgres from "postgres";
import {
	createPostgresEventStore,
	type PgPoolLike,
	type PgRow,
} from "../../../packages/internal/data/eventstore-postgres/dist/index.js";

const url = process.env.HOBO_TEST_POSTGRES_URL;
if (!url) throw Error("Set HOBO_TEST_POSTGRES_URL to a disposable database");
const smoke = process.argv.includes("--smoke");
const names = ["values", "named", "postgresjs", "copy", "unnest"];
const types = Array.from(
	{ length: 18 },
	(_, i) =>
		`$${i + 1}::${i === 0 ? "bigint" : i === 2 || i === 5 ? "integer" : "text"}[]`,
).join(",");
for (let round = 0; round < (smoke ? 1 : 3); round++) {
	for (let j = 0; j < names.length; j++) {
		const name = names[(j + round * 2) % names.length];
		assert(name);
		const schema = `full_${randomUUID().replaceAll("-", "")}`;
		const pgPool = new pg.Pool({ connectionString: url, max: 4 });
		const sql = postgres(url, { max: 4 });
		let ready = false;
		let inserted = 0;
		const pool: PgPoolLike = {
			async connect() {
				if (ready && name === "postgresjs") {
					const c = await sql.reserve();
					return {
						release() {
							c.release();
						},
						async query(text, values = []) {
							const rows = await c.unsafe<PgRow[]>(
								text,
								values.map((v) => (Array.isArray(v) ? c.array(v) : v)),
								{ prepare: values.length > 0 },
							);
							return { rows: [...rows], rowCount: rows.count };
						},
					};
				}
				const c = await pgPool.connect();
				return {
					release(destroy) {
						c.release(destroy);
					},
					async query(text, values = []) {
						if (text.startsWith(`INSERT INTO "${schema}".events`)) {
							inserted += values.length / 18;
							if (name === "named")
								return c.query({
									name: `batch${values.length}`,
									text,
									values: [...values],
								});
							if (name === "unnest") {
								const arrays = Array.from({ length: 18 }, (_, i) =>
									Array.from(
										{ length: values.length / 18 },
										(_, j) => values[18 * j + i],
									),
								);
								return c.query(
									`${text.slice(0, text.indexOf("VALUES"))}SELECT * FROM unnest(${types})`,
									arrays,
								);
							}
							if (name === "copy") {
								const csv = values
									.map(
										(v, i) =>
											(v === null
												? ""
												: `"${String(v).replaceAll('"', '""')}"`) +
											((i + 1) % 18 ? "," : "\n"),
									)
									.join("");
								await pipeline(
									[Buffer.from(csv)],
									c.query(
										copyFrom(
											`COPY "${schema}".events FROM STDIN WITH (FORMAT csv)`,
										),
									),
								);
								return { rows: [], rowCount: values.length / 18 };
							}
						}
						return c.query(text, [...values]);
					},
				};
			},
			end: () => pgPool.end(),
		};
		const store = createPostgresEventStore({
			config: { connectionString: url, schema },
			pool,
		});
		try {
			await store.ready();
			ready = true;
			for (const [size, writers, bytes] of [
				[1, 1, 128],
				[16, 4, 128],
				[64, 1, 4096],
				[256, 1, 128],
			] as const) {
				const events = Array.from({ length: size }, (_, n) => ({
					type: "bench.Written",
					data: { n, body: "x".repeat(bytes) },
				}));
				inserted = 0;
				const times: number[] = [];
				const iterations = smoke ? 2 : 35;
				for (let i = 0; i < iterations; i++) {
					const t = performance.now();
					const res = await Promise.all(
						Array.from({ length: writers }, (_, w) =>
							store.append(`s${size}-${w}`, events, {
								expectedSeq: i * size,
								actor: { kind: "system", id: "bench" },
								tenant: "bench",
							}),
						),
					);
					const elapsed = performance.now() - t;
					if (i >= (smoke ? 1 : 5)) times.push(elapsed);
					for (const result of res) assert.equal(result.appended.length, size);
				}
				if (name !== "postgresjs")
					assert.equal(inserted, iterations * size * writers);
				times.sort((a, b) => a - b);
				console.log(
					JSON.stringify({
						name,
						test: "append",
						size,
						writers,
						bytes,
						round,
						p50: times[Math.ceil(times.length * 0.5) - 1],
						p95: times[Math.ceil(times.length * 0.95) - 1],
					}),
				);
				for (let w = 0; w < writers; w++) {
					let count = 0;
					for await (const e of store.read(`s${size}-${w}`)) {
						assert.equal(e.seq, ++count);
						assert.deepEqual(e.data, events[(count - 1) % size]?.data);
					}
					assert.equal(count, iterations * size);
				}
			}
		} finally {
			await store.end();
			await sql.end();
			await pgPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
			await pgPool.end();
		}
	}
}
