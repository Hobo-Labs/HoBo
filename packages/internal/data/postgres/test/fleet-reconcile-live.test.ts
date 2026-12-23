import { DEFAULT_FLEET_POLICY } from "@hobo/economics-backend-routing";
import {
	type AssignmentEntry,
	Health,
	parseMemberName,
} from "@hobo/fleet-core";
import { afterAll, describe, expect, it } from "vitest";
import { addUsage, readUsage } from "../src/fleet/usage.js";
import {
	createUsageMeter,
	ensureFleetControlTables,
	type PostgresFleetReconcileOptions,
	reconcileFleet,
	sqlAssignmentReplica,
} from "../src/index.js";
import { LIVE_URL } from "./engine-support.js";
import {
	type LiveBackend,
	layout,
	openLiveFleet,
} from "./fleet-live-support.js";

const START = Date.UTC(2026, 10, 11);
const TABLE = "CREATE TABLE IF NOT EXISTS app_t (v text)";

const sealedSwitch = (target: string): AssignmentEntry => ({
	epoch: 2,
	active: parseMemberName("a"),
	sealed: true,
	target: parseMemberName(target),
	reason: "switch:cost",
	lossWindowMs: undefined,
	decidedAtMs: START,
	decidedBy: "service:other",
	members: undefined,
});

describe.skipIf(!LIVE_URL)("reconcileFleet — live PostgreSQL", () => {
	const live = openLiveFleet();
	afterAll(() => live.close());

	async function fleetOf(...names: readonly string[]) {
		const backends = await Promise.all(names.map((name) => live.backend(name)));
		let clock = START;
		const slept: number[] = [];
		let onSleep: () => Promise<void> = async () => {};
		const reconcile = (
			overrides: Partial<PostgresFleetReconcileOptions> = {},
		) =>
			reconcileFleet({
				backends,
				layout,
				models: [],
				policy: DEFAULT_FLEET_POLICY,
				leaseMs: 1000,
				graceMs: 500,
				ensureSchema: async (backend) => {
					await backend.executor.query(TABLE);
				},
				checkBudget: () => ({ ok: true, code: "ok", reason: "affordable" }),
				meter: undefined,
				limits: undefined,
				decidedBy: "service:reconcile",
				now: () => clock,
				sleep: async (ms) => {
					slept.push(ms);
					clock += ms;
					await onSleep();
				},
				log: () => {},
				...overrides,
			});
		const at = (name: string): LiveBackend => {
			const found = backends.find((backend) => backend.id === name);
			if (found === undefined) throw new Error(`no backend ${name}`);
			return found;
		};
		const seal = async (target: string) => {
			for (const backend of backends)
				await sqlAssignmentReplica(backend, layout).accept(
					sealedSwitch(target),
				);
		};
		return {
			reconcile,
			at,
			seal,
			slept,
			whileSleeping: (run: () => Promise<void>) => {
				onSleep = run;
			},
		};
	}

	it("creates a missing standby schema, then keeps the standbys current", async () => {
		const { reconcile, at } = await fleetOf("a", "b", "c");
		await at("a").run(`${TABLE}; INSERT INTO app_t VALUES ('one')`);
		const report = await reconcile();
		expect(report.replications).toMatchObject([
			{ source: "a", target: "b", status: "replicated", rows: 1 },
			{ source: "a", target: "c", status: "replicated", rows: 1 },
		]);
		expect(await at("c").texts("SELECT v FROM app_t")).toEqual(["one"]);
		expect(report.observations.map((entry) => entry.observation)).toMatchObject(
			[
				{ ready: true, lagMs: 0 },
				{ ready: true, health: Health.REACHABLE },
				{ ready: true, health: Health.REACHABLE },
			],
		);
	});

	it("reports a standby whose schema cannot be repaired as not ready", async () => {
		const { reconcile, at } = await fleetOf("a", "b", "c");
		await at("a").run(TABLE);
		await at("b").run("CREATE TABLE app_t (other text)");
		const report = await reconcile();
		expect(report.replications[0]).toMatchObject({
			target: "b",
			status: "refused",
			refusal: "schema-mismatch",
			rows: undefined,
		});
		expect(report.observations[1]?.observation.ready).toBe(false);
	});

	it("reports a copy that failed with the kind of failure", async () => {
		const { reconcile, at } = await fleetOf("a", "b", "c");
		await at("a").run(TABLE);
		await at("b").run(TABLE);
		at("b").fault.loseReplyTo = /^\s*INSERT INTO fleet_watermarks/u;
		const report = await reconcile();
		expect(report.replications[0]).toMatchObject({
			target: "b",
			status: "failed",
			failure: Health.UNREACHABLE,
			refusal: undefined,
		});
	});

	it("finishes a sealed switch only after copying the writer's last writes", async () => {
		const { reconcile, at, seal, slept, whileSleeping } = await fleetOf(
			"a",
			"b",
			"c",
		);
		await at("a").run(TABLE);
		await reconcile();
		await seal("b");
		whileSleeping(() => at("a").run("INSERT INTO app_t VALUES ('last')"));
		const report = await reconcile();
		expect(slept[0]).toBe(1500);
		expect(report.transitions[0]).toMatchObject({
			step: "activate",
			status: "decided",
			active: "b",
			reason: "switch-complete",
		});
		expect(report.assignment).toMatchObject({ active: "b", sealed: false });
		expect(await at("b").texts("SELECT v FROM app_t")).toEqual(["last"]);
	});

	it.each([
		[
			"its target cannot be copied to",
			"b",
			"switch-aborted:oversized",
			{ limits: { maxRows: 0 } },
		],
		["its target left the fleet", "gone", "switch-aborted:backend-missing", {}],
	] as const)(
		"returns the writer its lease when a switch's %s",
		async (_, target, reason, overrides) => {
			const { reconcile, at, seal } = await fleetOf("a", "b", "c");
			await at("a").run(`${TABLE}; INSERT INTO app_t VALUES ('one')`);
			await reconcile();
			await at("a").run("INSERT INTO app_t VALUES ('two')");
			await seal(target);
			const report = await reconcile(overrides);
			expect(report.transitions[0]).toMatchObject({ step: "unseal", reason });
			expect(report.assignment).toMatchObject({ active: "a", sealed: false });
		},
	);

	it("returns the writer its lease when the target stops answering", async () => {
		const { reconcile, at, seal, whileSleeping } = await fleetOf("a", "b", "c");
		await at("a").run(TABLE);
		await reconcile();
		await seal("b");
		whileSleeping(async () => {
			at("b").fault.up = false;
		});
		const report = await reconcile();
		expect(report.transitions[0]).toMatchObject({
			step: "unseal",
			reason: "switch-aborted:unreachable",
		});
		expect(report.assignment?.active).toBe("a");
	});

	it("waits for another copy into the target, then leaves the switch sealed", async () => {
		const { reconcile, at, seal, slept } = await fleetOf("a", "b", "c");
		await at("a").run(TABLE);
		await reconcile();
		await seal("b");
		const report = await at("b").executor.session(async (session) => {
			await session.query(
				"SELECT pg_advisory_lock_shared(1212112710, hashtext($1))::text",
				[layout.assignmentTable],
			);
			const stopped = await reconcile();
			await session.query("SELECT pg_advisory_unlock_all()::text");
			return stopped;
		});
		expect(slept).toEqual([1500, 2000, 2000, 2000, 2000, 2000]);
		expect(report).toMatchObject({ status: "undecided", transitions: [] });
		expect((await reconcile()).assignment?.active).toBe("b");
	});
});

describe.skipIf(!LIVE_URL)("fleet usage — live PostgreSQL", () => {
	const live = openLiveFleet();
	afterAll(() => live.close());
	const PERIOD = "2026-11";

	it("counts a flush once even when its reply is lost", async () => {
		const backend = await live.backend("a");
		const meter = createUsageMeter();
		const total = () => meter.readOperations(backend, layout, PERIOD);
		meter.record("a", 5);
		backend.fault.loseReplyTo = /INSERT INTO fleet_usage_cursors/u;
		await meter.flush([backend], layout, START);
		expect(meter.pending("a")).toBe(5);
		meter.record("a");
		expect(await total()).toBe(6);
		expect(meter.pending("a")).toBe(1);
		await meter.flush([backend], layout, START);
		expect(meter.pending("a")).toBe(0);
		expect(await readUsage(backend, layout, PERIOD)).toEqual([
			{ period: PERIOD, unit: "operations", used: 6 },
		]);
		expect(
			await createUsageMeter().readOperations(backend, layout, PERIOD),
		).toBe(6);
	});

	it("refuses a measurement that overlaps another, and another table's batch", async () => {
		const backend = await live.backend("a");
		const meter = createUsageMeter();
		const first = meter.readOperations(backend, layout, PERIOD);
		await expect(meter.readOperations(backend, layout, PERIOD)).rejects.toThrow(
			"overlaps another operation",
		);
		expect(await first).toBe(0);
		meter.record("a", 2);
		backend.fault.up = false;
		await meter.flush([backend], layout, START);
		backend.fault.up = true;
		await expect(
			meter.readOperations(
				backend,
				{ ...layout, usageTable: "fleet_other" },
				PERIOD,
			),
		).rejects.toThrow("belongs to another table");
		expect(await meter.readOperations(backend, layout, PERIOD)).toBe(2);
	});

	it("adds storage readings and refuses a count no counter can hold", async () => {
		const backend = await live.backend("a");
		const add = (used: number) =>
			addUsage(backend, layout, {
				period: PERIOD,
				unit: "storage-bytes",
				used,
			});
		await add(3);
		await add(0);
		await add(4);
		await expect(add(-1)).rejects.toThrow("non-negative integer");
		await expect(add(0.5)).rejects.toThrow("non-negative integer");
		expect(await readUsage(backend, layout, PERIOD)).toEqual([
			{ period: PERIOD, unit: "storage-bytes", used: 7 },
		]);
		const meter = createUsageMeter();
		expect(() => meter.record("a", -1)).toThrow("safe count range");
		await addUsage(backend, layout, {
			period: PERIOD,
			unit: "operations",
			used: Number.MAX_SAFE_INTEGER,
		});
		meter.record("a");
		await expect(meter.readOperations(backend, layout, PERIOD)).rejects.toThrow(
			"combined usage exceeds",
		);
		await backend.run(
			"INSERT INTO fleet_usage VALUES ('2026-11', 'x', 1, now())",
		);
		await expect(readUsage(backend, layout, PERIOD)).rejects.toThrow(
			"unknown unit",
		);
	});
});

describe.skipIf(!LIVE_URL)("fleet control tables — live PostgreSQL", () => {
	const live = openLiveFleet();
	afterAll(() => live.close());
	const NO_WRITER = `INSERT INTO fleet_assignments (epoch, active, sealed, target, reason, decided_at, decided_by)
		VALUES (9, NULL, false, NULL, 'no-writer', now(), 'test')`;

	async function legacy() {
		const backend = await live.backend("a");
		await backend.run(`DELETE FROM fleet_assignments;
			ALTER TABLE fleet_assignments ADD CONSTRAINT old_guard CHECK (target IS DISTINCT FROM active);
			INSERT INTO fleet_assignments (epoch, active, sealed, reason, decided_at, decided_by)
			VALUES (1, 'a', false, 'bootstrap', now(), 'test')`);
		await expect(backend.run(NO_WRITER)).rejects.toThrow("old_guard");
		return backend;
	}

	it("keeps the old check when its replacement's name is taken", async () => {
		const backend = await legacy();
		await backend.run(
			"ALTER TABLE fleet_assignments ADD CONSTRAINT fleet_assignment_target_guard CHECK (epoch < 1000)",
		);
		await expect(ensureFleetControlTables(backend, layout)).rejects.toThrow(
			"already in use",
		);
		await expect(backend.run(NO_WRITER)).rejects.toThrow("old_guard");
	});
});
