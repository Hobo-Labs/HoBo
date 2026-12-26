import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import {
	defineContract,
	field,
	model,
	postgres16,
	postgresDriver,
	type,
} from "@prisma/orm-postgres/contract-builder";
import postgres from "@prisma/orm-postgres/runtime";
import { drizzle } from "drizzle-orm/node-postgres";
import { bigint, integer, pgSchema, text } from "drizzle-orm/pg-core";
import knex from "knex";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { from as copyFrom } from "pg-copy-streams";
import postgresJs from "postgres";
import { DataTypes, Sequelize } from "sequelize";
import { DataSource } from "typeorm";
import { createPostgresEventStore } from "../../dist/index.js";

const url = process.env.HOBO_TEST_POSTGRES_URL;
if (!url)
	throw Error("Set HOBO_TEST_POSTGRES_URL to a disposable PostgreSQL database");
const schema = `compare_${randomUUID().replaceAll("-", "")}`;
const table = `${schema}.events`;
const store = createPostgresEventStore({
	config: { connectionString: url, schema },
});
const pool = new pg.Pool({ connectionString: url, max: 1 });
const prismaPool = new pg.Pool({ connectionString: url, max: 1 });
const sql = postgresJs(url, { max: 1 });
const k = knex({ client: "pg", connection: url, pool: { min: 0, max: 1 } });
const orm = new DataSource({ type: "postgres", url, poolSize: 1 });
const contract = defineContract({
	requiredCapabilities: [...postgres16, ...postgresDriver],
	namespaces: [schema],
	models: {
		events: model("events", {
			namespace: schema,
			fields: {
				global_position: field.column(type.BigInt()).id(),
				stream_id: field.column(type.Text()),
				seq: field.column(type.Int4()),
				id: field.column(type.Text()),
				type: field.column(type.Text()),
				v: field.column(type.Int4()),
				ts: field.column(type.Text()),
				actor: field.column(type.Text()),
				tenant: field.column(type.Text()),
				project: field.column(type.Text()).optional(),
				causation_id: field.column(type.Text()).optional(),
				correlation_id: field.column(type.Text()).optional(),
				lane: field.column(type.Text()).optional(),
				payload_codec: field.column(type.Text()),
				data: field.column(type.Text()),
				metadata_codec: field.column(type.Text()),
				meta: field.column(type.Text()),
				idempotency_key: field.column(type.Text()).optional(),
			},
		}),
	},
});
const prisma = postgres({ contract, pg: prismaPool });
const seq = new Sequelize(url, { logging: false, pool: { max: 1 } });
const dr = drizzle(pool);
const drTable = pgSchema(schema).table("events", {
	global_position: bigint({ mode: "bigint" }),
	stream_id: text(),
	seq: integer(),
	id: text(),
	type: text(),
	v: integer(),
	ts: text(),
	actor: text(),
	tenant: text(),
	project: text(),
	causation_id: text(),
	correlation_id: text(),
	lane: text(),
	payload_codec: text(),
	data: text(),
	metadata_codec: text(),
	meta: text(),
	idempotency_key: text(),
});
function fixture(n: number, bytes: number) {
	return {
		global_position: BigInt(n),
		stream_id: "s",
		seq: n,
		id: `evt${n}`,
		type: "bench.Written",
		v: 1,
		ts: "2026-01-01T00:00:00.000Z",
		actor: '{"kind":"system","id":"bench"}',
		tenant: "tenant",
		project: n % 2 ? "project" : null,
		causation_id: null,
		correlation_id: "batch",
		lane: null,
		payload_codec: "json",
		data: JSON.stringify({
			n,
			body: "x".repeat(bytes),
			label: "O'Brien ☃, $1 \"",
		}),
		metadata_codec: "json",
		meta: "{}",
		idempotency_key: n % 2 ? `key${n}` : null,
	};
}
type Row = ReturnType<typeof fixture>;
const cols: (keyof Row)[] = [
	"global_position",
	"stream_id",
	"seq",
	"id",
	"type",
	"v",
	"ts",
	"actor",
	"tenant",
	"project",
	"causation_id",
	"correlation_id",
	"lane",
	"payload_codec",
	"data",
	"metadata_codec",
	"meta",
	"idempotency_key",
];
assert.deepEqual(cols, Object.keys(fixture(1, 0)));
const seqModel = seq.define(
	"events",
	Object.fromEntries(
		cols.map((c) => [
			c,
			{
				type:
					c === "global_position"
						? DataTypes.BIGINT
						: c === "seq" || c === "v"
							? DataTypes.INTEGER
							: DataTypes.TEXT,
				primaryKey: c === "global_position",
			},
		]),
	),
	{ tableName: "events", schema, timestamps: false },
);
const ky = new Kysely<{ events: Row }>({
	dialect: new PostgresDialect({ pool }),
}).withSchema(schema);
const tuples = Array.from(
	{ length: 256 },
	(_, i) => `(${cols.map((_, j) => `$${i * cols.length + j + 1}`).join(",")})`,
);
const prefix = `INSERT INTO ${table} (${cols.join(",")}) `;
const unnest = `${prefix}SELECT * FROM unnest(${cols.map((c, i) => `$${i + 1}::${c === "global_position" ? "bigint" : c === "seq" || c === "v" ? "integer" : "text"}[]`).join(",")})`;
const valuesText = (size: number) =>
	`${prefix}VALUES ${tuples.slice(0, size).join(",")}`;
function values(rows: Row[]) {
	return {
		text: valuesText(rows.length),
		values: rows.flatMap((r) => Object.values(r)),
	};
}
const typeInsert = (r: Row[]) =>
	orm.createQueryBuilder().insert().into(table, cols).values(r);
const knexInsert = (r: Row[]) => k.withSchema(schema).table("events").insert(r);
const insertDr = (r: Row[]) => dr.insert(drTable).values(r);
const insertKy = (r: Row[]) => ky.insertInto("events").values(r);
const builds = {
	values: (r: Row[]) => values(r).text.length,
	knex: (r: Row[]) => knexInsert(r).toSQL().toNative().sql.length,
	kysely: (r: Row[]) => insertKy(r).compile().sql.length,
	drizzle: (r: Row[]) => insertDr(r).toSQL().sql.length,
	typeorm: (r: Row[]) => typeInsert(r).getQueryAndParameters()[0].length,
};
const writes = {
	values: (r: Row[]) => pool.query(values(r)),
	named: (r: Row[]) => pool.query({ ...values(r), name: `events${r.length}` }),
	unnest: (r: Row[]) =>
		pool.query(
			unnest,
			cols.map((c) => r.map((row) => row[c])),
		),
	postgresjs: (r: Row[]) => {
		return sql.unsafe(
			valuesText(r.length),
			r.flatMap(({ global_position, ...fields }) => [
				String(global_position),
				...Object.values(fields),
			]),
			{ prepare: true },
		);
	},
	copy: async (r: Row[]) => {
		const client = await pool.connect();
		try {
			const csv = r
				.map(
					(row) =>
						`${Object.values(row)
							.map((v) =>
								v === null ? "" : `"${String(v).replaceAll('"', '""')}"`,
							)
							.join(",")}\n`,
				)
				.join("");
			await pipeline(
				[Buffer.from(csv)],
				client.query(
					copyFrom(
						`COPY ${table} (${cols.join(",")}) FROM STDIN WITH (FORMAT csv)`,
					),
				),
			);
		} finally {
			client.release();
		}
	},
	knex: (r: Row[]) => knexInsert(r),
	kysely: (r: Row[]) => insertKy(r).execute(),
	drizzle: (r: Row[]) => insertDr(r).execute(),
	typeorm: (r: Row[]) => typeInsert(r).execute(),
	prisma: (r: Row[]) => {
		const events = prisma.orm[schema]?.events;
		if (events === undefined)
			throw new Error(`Prisma namespace ${schema} is not in the contract`);
		return events.createAndCount(r);
	},
	sequelize: (r: Row[]) => seqModel.bulkCreate(r, { returning: false }),
};
const smoke = process.argv.includes("--smoke");
let n = 0;
function report(
	test: string,
	name: string,
	size: number,
	bytes: number,
	round: number,
	times: number[],
) {
	times.sort((a, b) => a - b);
	console.log(
		JSON.stringify({
			test,
			name,
			size,
			bytes,
			round,
			p50: times[Math.ceil(times.length * 0.5) - 1],
			p95: times[Math.ceil(times.length * 0.95) - 1],
		}),
	);
}
try {
	await store.ready();
	await orm.initialize();
	await pool.query(
		`INSERT INTO ${schema}.streams(stream_id,revision,created_at,updated_at) VALUES ('s',0,'now','now')`,
	);
	const cases: [number, number][] = smoke
		? [[2, 128]]
		: [
				[1, 128],
				[16, 128],
				[64, 4096],
				[256, 128],
			];
	for (const [size, bytes] of cases) {
		const sample = Array.from({ length: size }, (_, i) =>
			fixture(i + 1, bytes),
		);
		for (let round = 0; round < (smoke ? 1 : 3); round++) {
			for (const [name, build] of Object.entries(builds)) {
				const times = [];
				const repeats = smoke ? 1 : Math.max(2, Math.ceil(100 / size));
				for (let i = -5; i < (smoke ? 1 : 30); i++) {
					const t = performance.now();
					let total = 0;
					for (let j = 0; j < repeats; j++) total += build(sample);
					const ms = performance.now() - t;
					assert(total > 0);
					if (i >= 0) times.push(ms / repeats);
				}
				report("compile", name, size, bytes, round, times);
			}
			const list = Object.entries(writes);
			for (let j = 0; j < list.length; j++) {
				const entry = list[(j + round * 4) % list.length];
				assert(entry);
				const [name, write] = entry;
				const times = [];
				for (let i = -3; i < (smoke ? 1 : 20); i++) {
					const rows = Array.from({ length: size }, () => fixture(++n, bytes));
					const t = performance.now();
					await write(rows);
					const ms = performance.now() - t;
					if (i >= 0) times.push(ms);
					if (i === -3) {
						const result = await pool.query(
							`SELECT * FROM ${table} WHERE global_position>$1 ORDER BY global_position`,
							[n - size],
						);
						assert.deepEqual(
							result.rows,
							rows.map((row) => ({
								...row,
								global_position: String(row.global_position),
							})),
							name,
						);
					}
				}
				report("insert", name, size, bytes, round, times);
			}
		}
	}
	assert.equal(
		Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count),
		n,
	);
} finally {
	await Promise.all([
		store.end(),
		sql.end(),
		prisma.close().finally(() => prismaPool.end()),
		seq.close(),
		k.destroy(),
		orm.isInitialized ? orm.destroy() : undefined,
	]);
	await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
	await ky.destroy();
}
