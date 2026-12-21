import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createPostgresEventStore } from "../../dist/index.js";

const connectionString = process.env.HOBO_TEST_POSTGRES_URL;
if (!connectionString) throw new Error("Set HOBO_TEST_POSTGRES_URL");
const schema = `bench_${randomUUID().replaceAll("-", "")}`;
const store = createPostgresEventStore({
	config: { connectionString, schema },
});
const admin = new pg.Client({ connectionString });
await admin.connect();
try {
	await store.ready();
	for (const [kind, size] of [
		["fresh", 1],
		["fresh", 16],
		["fresh", 64],
		["fresh", 256],
		["duplicate", 128],
		["retry", 128],
	] as const) {
		const stream = `bench:${kind}:${size}`;
		const events = Array.from({ length: size }, (_, n) => ({
			type: "bench.Written",
			data: { n, body: "x".repeat(128) },
		}));
		const samples: number[] = [];
		for (let i = 0; i < 60; i++) {
			const batch =
				kind === "fresh"
					? events
					: events.map((event, n) => ({
							...event,
							meta: { idempotencyKey: `${kind === "retry" ? 0 : i}-${n}` },
						}));
			const inputs = kind === "duplicate" ? [...batch, ...batch] : batch;
			const retry = kind === "retry" && i > 0;
			const start = performance.now();
			const result = await store.append(stream, inputs, {
				expectedSeq: retry ? 0 : i * size,
				actor: { kind: "system", id: "bench" },
				tenant: "bench",
			});
			const ms = performance.now() - start;
			assert.equal(result.appended.length, retry ? 0 : size);
			assert.equal(
				result.deduped.length,
				kind === "duplicate" || retry ? size : 0,
			);
			if (i >= 10) samples.push(ms);
		}
		samples.sort((a, b) => a - b);
		process.stdout.write(
			`${JSON.stringify({ kind, size, p50ms: samples[24], p95ms: samples[47] })}\n`,
		);
	}
} finally {
	await store.end();
	await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
	await admin.end();
}
