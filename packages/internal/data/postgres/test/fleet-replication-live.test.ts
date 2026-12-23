import type { AssignmentEntry } from "@hobo/fleet-core";
import { parseMemberName } from "@hobo/fleet-core";
import { afterAll, describe, expect, it } from "vitest";
import {
	type PostgresBackend,
	readDataDigests,
	readSequencePositions,
	readWatermark,
	replicateSnapshot,
	sqlAssignmentReplica,
	standbyLagMs,
} from "../src/index.js";
import { LIVE_URL } from "./engine-support.js";
import {
	type LiveBackend,
	layout,
	openLiveFleet,
} from "./fleet-live-support.js";

const PARENT = `CREATE TABLE app_streams (
	id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	"Weird ""name""" text,
	doc json,
	at timestamptz,
	raw bytea,
	ratio float8,
	span interval,
	doubled bigint GENERATED ALWAYS AS (id * 2) STORED
)`;
const CHILD = `CREATE TABLE app_events (
	stream bigint NOT NULL REFERENCES app_streams (id),
	body text
)`;
const ROWS = `INSERT INTO app_streams ("Weird ""name""", doc, at, raw, ratio, span) VALUES
	('plain', '{"a": 1}', '2026-12-01T10:00:00Z', '\\x00ff', 0.1, '1 day 2 hours'),
	(NULL, 'null', NULL, NULL, 'NaN', NULL),
	('NULL', NULL, 'infinity', '\\x', 1e308, '-1 month'),
	(E'quote " and \\\\ and\\nnewline', '[]', '1999-12-31T23:59:59.999999Z', '\\x5c', -0.0, '0')`;

const bootstrap: AssignmentEntry = {
	epoch: 1,
	active: parseMemberName("a"),
	sealed: false,
	target: undefined,
	reason: "bootstrap",
	lossWindowMs: undefined,
	decidedAtMs: 0,
	decidedBy: "bootstrap",
	members: undefined,
};

async function assign(
	backends: readonly PostgresBackend[],
	entry: AssignmentEntry = bootstrap,
) {
	for (const backend of backends)
		await sqlAssignmentReplica(backend, layout).accept(entry);
}

const digests = (backend: PostgresBackend) => readDataDigests(backend, layout);

describe.skipIf(!LIVE_URL)("snapshot replication — live PostgreSQL", () => {
	const fleet = openLiveFleet();
	afterAll(() => fleet.close());

	async function pair(tables = `${PARENT}; ${CHILD}`) {
		const source = await fleet.backend("a");
		const target = await fleet.backend("b", {
			TimeZone: "Asia/Kolkata",
			bytea_output: "escape",
			extra_float_digits: "0",
		});
		for (const backend of [source, target]) await backend.run(tables);
		await assign([source, target]);
		const copy = (
			overrides: Partial<Parameters<typeof replicateSnapshot>[0]> = {},
		) =>
			replicateSnapshot({
				source,
				target,
				layout,
				assignment: bootstrap,
				...overrides,
			});
		return { source, target, copy };
	}

	it("copies related tables exactly, whatever the target session prints by default", async () => {
		const { source, target, copy } = await pair();
		await source.run(ROWS);
		await source.run(
			"INSERT INTO app_events SELECT 1 + n % 4, repeat('x', n) FROM generate_series(0, 99) n",
		);
		await target.run("INSERT INTO app_streams (ratio) VALUES (7)");
		expect(await readWatermark(target, layout)).toBeUndefined();

		const outcome = await copy({ limits: { batchRows: 20, batchBytes: 400 } });

		expect(outcome).toMatchObject({
			status: "replicated",
			watermark: { source: "a", sourceEpoch: 1, rowCount: 104 },
		});
		if (outcome.status !== "replicated") return;
		expect(await digests(target)).toEqual(await digests(source));
		expect(outcome.watermark.tables).toEqual(await digests(source));
		expect(await readWatermark(target, layout)).toEqual(outcome.watermark);
		expect(standbyLagMs(outcome.watermark, 0)).toBe(0);
		expect(
			standbyLagMs(outcome.watermark, outcome.watermark.snapshotAtMs + 5),
		).toBe(5);
		expect(
			await target.texts(
				"SELECT (doc IS NULL)::text FROM app_streams ORDER BY id",
			),
		).toEqual(["false", "false", "true", "false"]);
	});

	it("rewrites nothing when the target already holds the snapshot", async () => {
		const { source, copy } = await pair();
		await source.run(ROWS);
		expect(await copy()).toMatchObject({ status: "replicated" });
		expect(await copy()).toMatchObject({
			status: "replicated",
			watermark: { rowCount: 4, byteCount: 0 },
		});
	});

	it("rewrites only the table that changed when no foreign key joins them", async () => {
		const { source, target, copy } = await pair(
			"CREATE TABLE app_big (v text); CREATE TABLE app_small (v text)",
		);
		await source.run("INSERT INTO app_big VALUES (repeat('x', 5000))");
		await copy();
		await source.run("INSERT INTO app_small VALUES ('y')");
		const outcome = await copy();
		expect(outcome).toMatchObject({ watermark: { byteCount: 9 } });
		expect(await digests(target)).toEqual(await digests(source));
	});

	it("moves a sequence forward and never back", async () => {
		const { source, target, copy } = await pair();
		const position = async (backend: LiveBackend) =>
			(await readSequencePositions(backend, layout)).map(({ value }) => value);
		expect(await position(source)).toEqual([undefined]);
		await copy();
		expect(await position(target)).toEqual([undefined]);
		await source.run(ROWS);
		await copy();
		expect(await position(target)).toEqual([4]);
		await target.run(
			"SELECT setval(pg_get_serial_sequence('app_streams', 'id'), 90)",
		);
		await source.run("INSERT INTO app_streams (ratio) VALUES (1)");
		await copy();
		expect(await position(target)).toEqual([90]);
	});

	it("copies a fleet with no data tables at all", async () => {
		const { copy } = await pair("SELECT 1");
		expect(await copy()).toMatchObject({
			status: "replicated",
			watermark: { rowCount: 0, tables: [] },
		});
	});

	const MISMATCHES: readonly (readonly [string, "a" | "b", string, string])[] =
		[
			[
				"a missing table",
				"b",
				"DROP TABLE app_events",
				"table app_events is missing on target",
			],
			[
				"an extra table",
				"b",
				"CREATE TABLE app_more (v text)",
				"table app_more is missing on source",
			],
			[
				"a missing column",
				"b",
				"ALTER TABLE app_events DROP body",
				"column app_events.body is missing on target",
			],
			[
				"an extra column",
				"b",
				"ALTER TABLE app_events ADD more text",
				"table app_events has extra columns on target",
			],
			[
				"another type",
				"b",
				"ALTER TABLE app_events ALTER body TYPE varchar(9)",
				"column app_events.body is text on source and character varying(9) on target",
			],
			[
				"a sequence on one side",
				"b",
				"ALTER TABLE app_streams ALTER id DROP IDENTITY",
				"column app_streams.id owns a sequence on one side only",
			],
			[
				"a table without columns",
				"a",
				"ALTER TABLE app_events DROP body, DROP stream",
				"table app_events has no columns",
			],
		];
	it.each(MISMATCHES)(
		"refuses %s and keeps what the target holds",
		async (_, side, change, detail) => {
			const { source, target, copy } = await pair();
			await source.run(ROWS);
			await (side === "a" ? source : target).run(change);
			await target.run(
				"INSERT INTO app_streams (id, ratio) OVERRIDING SYSTEM VALUE VALUES (7, 7)",
			);
			expect(await copy()).toEqual({
				status: "refused",
				refusal: "schema-mismatch",
				detail,
			});
			expect(await target.texts("SELECT ratio::text FROM app_streams")).toEqual(
				["7"],
			);
			expect(await readWatermark(target, layout)).toBeUndefined();
		},
	);

	it("refuses a copy the assignment does not allow", async () => {
		const { source, target, copy } = await pair();
		const second: AssignmentEntry = { ...bootstrap, epoch: 2, reason: "later" };
		expect(await copy({ target: source })).toMatchObject({
			refusal: "same-backend",
		});
		expect(
			await copy({
				assignment: { ...bootstrap, active: parseMemberName("b") },
			}),
		).toMatchObject({ refusal: "source-is-not-writer" });
		expect(await copy({ assignment: second })).toMatchObject({
			refusal: "target-log-differs",
			detail: "the target's newest entry is epoch 1, not the resolved epoch 2",
		});
		await assign([target], { ...second, active: parseMemberName("b") });
		expect(await copy()).toMatchObject({
			refusal: "target-is-writer",
			detail: "the target's own log names it writer at epoch 2",
		});
		const fresh = await fleet.backend("c");
		expect(await copy({ target: fresh })).toMatchObject({
			refusal: "target-log-differs",
			detail: "the target's newest entry is epoch 0, not the resolved epoch 1",
		});
	});

	it("refuses a second copy while one holds the target's lock", async () => {
		const { target, copy } = await pair();
		await target.executor.session(async (session) => {
			await session.query("BEGIN");
			await session.query(
				"SELECT pg_advisory_xact_lock(1212112710, hashtext($1))::text",
				[layout.assignmentTable],
			);
			expect(await copy()).toMatchObject({ refusal: "busy" });
			await session.query("COMMIT");
		});
		expect(await copy()).toMatchObject({ status: "replicated" });
	});

	it("refuses a source over the row limit or the byte limit", async () => {
		const { source, target, copy } = await pair("CREATE TABLE app_t (v text)");
		await source.run(
			"INSERT INTO app_t SELECT '€€€€' FROM generate_series(1, 3)",
		);
		expect(await copy({ limits: { maxRows: 2 } })).toEqual({
			status: "refused",
			refusal: "oversized",
			detail: "3 rows exceed the limit of 2",
		});
		const bytes = 3 * Buffer.byteLength('{"v":"€€€€"}');
		expect(await copy({ limits: { maxBytes: bytes - 1 } })).toEqual({
			status: "refused",
			refusal: "oversized",
			detail: `copied data exceeds ${bytes - 1} bytes at table app_t`,
		});
		expect(await target.texts("SELECT v FROM app_t")).toEqual([]);
		expect(await copy({ limits: { maxBytes: bytes } })).toMatchObject({
			watermark: { byteCount: bytes },
		});
	});

	it("rolls back a copy that does not read back as the source", async () => {
		const { source, target, copy } = await pair("CREATE TABLE app_t (v text)");
		await source.run("INSERT INTO app_t VALUES ('kept')");
		await target.run(`INSERT INTO app_t VALUES ('before');
			CREATE FUNCTION tamper() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN NEW.v = 'changed'; RETURN NEW; END$$;
			CREATE TRIGGER tamper BEFORE INSERT ON app_t FOR EACH ROW EXECUTE FUNCTION tamper()`);
		expect(await copy()).toEqual({
			status: "refused",
			refusal: "digest-mismatch",
			detail: "table app_t differs from the source after the copy",
		});
		expect(await target.texts("SELECT v FROM app_t")).toEqual(["before"]);
	});

	it("throws a failed statement and leaves the previous snapshot in place", async () => {
		const { source, target, copy } = await pair("CREATE TABLE app_t (v text)");
		await source.run("INSERT INTO app_t VALUES ('one')");
		await copy();
		const kept = await readWatermark(target, layout);
		await source.run("INSERT INTO app_t VALUES ('two')");
		target.fault.loseReplyTo = /^\s*INSERT INTO fleet_watermarks/u;
		await expect(copy()).rejects.toThrow("connection terminated");
		expect(await target.texts("SELECT v FROM app_t")).toEqual(["one"]);
		expect(await readWatermark(target, layout)).toEqual(kept);
	});
});
