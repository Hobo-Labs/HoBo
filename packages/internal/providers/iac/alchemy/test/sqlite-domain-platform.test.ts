import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Domain from "@alchemy.run/domain";
import { memoryKeys } from "@alchemy.run/domain/KeyStore";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vitest";
import {
	createSqliteDomainPlatform,
	DomainDeliveries,
	initSqliteDomainTables,
} from "../src/host/sqlite/domain-platform.js";
import { createNodeSqliteDriver } from "./support/node-sqlite-driver.js";

const CounterId = Schema.String.pipe(Schema.brand("CounterId"));

class Incremented extends Domain.Event("Incremented", {
	delta: Schema.Int,
}) {}

class IncrementCounter extends Domain.Command("IncrementCounter", {
	input: { aggregateId: CounterId, delta: Schema.Int },
	events: [Incremented],
	rejects: [],
}) {}

class CounterAggregate extends Domain.Aggregate("CounterAggregate", {
	id: CounterId,
	state: Schema.Struct({ total: Schema.Int }),
	initial: { total: 0 },
	keyOf: (command) => command.aggregateId,
	commands: [IncrementCounter],
	decide: {
		IncrementCounter: (_state, cmd) => [new Incremented({ delta: cmd.delta })],
	},
	evolve: {
		Incremented: (state, event) => ({ total: state.total + event.delta }),
	},
}) {}

class CounterSummaryView extends Domain.View("CounterSummaryView", {
	from: [CounterAggregate],
	key: CounterAggregate,
	state: Schema.Struct({
		total: Schema.Int,
		updates: Schema.Int,
	}),
	initial: { total: 0, updates: 0 },
	evolve: {
		Incremented: (state, event) => ({
			total: state.total + event.delta,
			updates: state.updates + 1,
		}),
	},
}) {}

class CounterDomain extends Domain.Model("CounterDomain", {
	aggregates: [CounterAggregate],
	views: [CounterSummaryView],
}) {}

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

describe("@hobo/iac-alchemy SQLite domain platform", () => {
	it("reads only the page and new tail rows, with a separate cursor per subscription", async () => {
		const driver = createNodeSqliteDriver({ path: ":memory:" });
		const rowCounts: number[] = [];
		const platform = createSqliteDomainPlatform({
			...driver,
			prepare(sql) {
				const statement = driver.prepare(sql);
				if (!sql.includes("FROM domain_view_entries")) return statement;
				return {
					...statement,
					all(...params) {
						const rows = statement.all(...params);
						rowCounts.push(rows.length);
						return rows;
					},
				};
			},
		});
		const layer = CounterDomain.layer(Layer.empty).pipe(
			Layer.provide(platform),
		);
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const counters = yield* CounterAggregate;
					const views = yield* CounterSummaryView;
					const aggregateId = CounterId.make("paged");
					const key = CounterAggregate.ref(aggregateId);
					const send = (delta: number) =>
						counters.send(new IncrementCounter({ aggregateId, delta }), {
							commandId: `page-${delta}`,
						});
					yield* Effect.forEach(
						Array.from({ length: 20 }, (_, i) => i + 1),
						send,
						{ discard: true },
					);
					rowCounts.length = 0;
					const asc = yield* views.list(key, { after: 16, take: 2 });
					const desc = yield* views.list(key, {
						after: 5,
						take: 2,
						order: "desc",
					});
					expect(asc.entries.map((entry) => entry.event.delta)).toEqual([
						17, 18,
					]);
					expect(desc.entries.map((entry) => entry.event.delta)).toEqual([
						4, 3,
					]);
					expect([asc.cursor, desc.cursor]).toEqual([18, 3]);
					const tail = views
						.events(key, { after: 19 })
						.pipe(Stream.map((entry) => entry.event.delta));
					const live = yield* tail.pipe(
						Stream.tap((delta) => (delta === 20 ? send(21) : Effect.void)),
						Stream.take(2),
						Stream.runCollect,
					);
					expect(live).toEqual([20, 21]);
					expect(yield* tail.pipe(Stream.take(2), Stream.runCollect)).toEqual([
						20, 21,
					]);
					expect(rowCounts).toEqual([3, 3, 1, 1, 2]);
				}).pipe(Effect.provide(layer), Effect.timeout("5 seconds")),
			);
		} finally {
			driver.close();
		}
	});

	it("requires a separate vault key store and preserves its ownership", async () => {
		const driver = createNodeSqliteDriver({ path: ":memory:" });
		try {
			const keysFor = (keyStore?: Domain.KeyStore["Service"]) =>
				Effect.runPromise(
					Effect.flatMap(Domain.Platform, (platform) => platform.keys).pipe(
						Effect.provide(
							createSqliteDomainPlatform(driver, keyStore ? { keyStore } : {}),
						),
					),
				);
			const missing = await keysFor();
			const failure = await Effect.runPromise(
				missing
					.create("owner", "value")
					.pipe(Effect.flip, Effect.provide(RuntimeContext.phantom)),
			);
			expect(failure).toMatchObject({ _tag: "VaultError", subject: "owner" });
			const separate = memoryKeys();
			expect(await keysFor(separate)).toBe(separate);
		} finally {
			driver.close();
		}
	});

	it("persists aggregate state, materialized views, and idempotent command receipts across full SQLite restarts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-sqlite-domain-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "domain.sqlite");
		const counterId = CounterId.make("station-counter-1");

		const firstDriver = createNodeSqliteDriver({ path: dbPath });
		try {
			const firstLayer = CounterDomain.layer(Layer.empty).pipe(
				Layer.provide(createSqliteDomainPlatform(firstDriver)),
			);
			const firstReceipt = await Effect.runPromise(
				Effect.gen(function* () {
					const counters = yield* CounterAggregate;
					const views = yield* CounterSummaryView;
					const r1 = yield* counters.send(
						new IncrementCounter({ aggregateId: counterId, delta: 5 }),
						{ commandId: "cmd-1" },
					);
					const r2 = yield* counters.send(
						new IncrementCounter({ aggregateId: counterId, delta: 7 }),
						{ commandId: "cmd-2" },
					);
					const snapshot = Option.getOrThrow(
						yield* views.get(CounterAggregate.ref(counterId)),
					);
					return { r1, r2, snapshot };
				}).pipe(Effect.provide(firstLayer)),
			);
			expect(firstReceipt.r1.version).toBe(1);
			expect(firstReceipt.r2.version).toBe(2);
			expect(firstReceipt.snapshot).toEqual({ total: 12, updates: 2 });
		} finally {
			firstDriver.close();
		}

		const reopenedDriver = createNodeSqliteDriver({ path: dbPath });
		try {
			const reopenedLayer = CounterDomain.layer(Layer.empty).pipe(
				Layer.provide(createSqliteDomainPlatform(reopenedDriver)),
			);
			const afterRestart = await Effect.runPromise(
				Effect.gen(function* () {
					const counters = yield* CounterAggregate;
					const views = yield* CounterSummaryView;
					const duplicate = yield* counters.send(
						new IncrementCounter({ aggregateId: counterId, delta: 7 }),
						{ commandId: "cmd-2" },
					);
					const conflict = yield* Effect.flip(
						counters.send(
							new IncrementCounter({ aggregateId: counterId, delta: 77 }),
							{ commandId: "cmd-2" },
						),
					);
					const r3 = yield* counters.send(
						new IncrementCounter({ aggregateId: counterId, delta: 3 }),
						{ commandId: "cmd-3" },
					);
					const snapshot = Option.getOrThrow(
						yield* views.get(CounterAggregate.ref(counterId)),
					);
					return { duplicate, conflict, r3, snapshot };
				}).pipe(Effect.provide(reopenedLayer)),
			);
			expect(afterRestart.duplicate.version).toBe(2);
			expect(afterRestart.duplicate.events).toEqual([
				new Incremented({ delta: 7 }),
			]);
			expect(afterRestart.conflict).toMatchObject({
				_tag: "CommandIdReused",
				commandId: "cmd-2",
			});
			expect(afterRestart.r3.version).toBe(3);
			expect(afterRestart.snapshot).toEqual({ total: 15, updates: 3 });
		} finally {
			reopenedDriver.close();
		}
	});

	it("drains pending outbox rows when aggregate store boots", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-sqlite-domain-outbox-drain-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "domain.sqlite");
		const counterId = CounterId.make("station-counter-outbox-drain");
		const driver = createNodeSqliteDriver({ path: dbPath });
		try {
			initSqliteDomainTables(driver);
			driver
				.prepare(
					"INSERT INTO domain_outbox (model_name, delivery_json) VALUES (?, ?)",
				)
				.run(
					"CounterDomain",
					JSON.stringify({
						target: { kind: "view", name: "CounterSummaryView" },
						key: counterId,
						source: `CounterAggregate/${counterId}`,
						seq: 1,
						origin: "CounterAggregate",
						tag: "Incremented",
						event: { _tag: "Incremented", delta: 3 },
						envelope: {
							id: `CounterAggregate/${counterId}/1`,
							stream: `CounterAggregate/${counterId}`,
							seq: 1,
							commandId: "cmd-drain-boot",
							at: Date.now(),
						},
					}),
				);
			driver
				.prepare(
					"INSERT INTO domain_aggregates (model_name, aggregate_name, instance_id, state_json, version) VALUES (?, ?, ?, ?, ?)",
				)
				.run(
					"CounterDomain",
					"CounterAggregate",
					counterId,
					JSON.stringify({ total: 3 }),
					1,
				);
			const layer = CounterDomain.layer(Layer.empty).pipe(
				Layer.provide(createSqliteDomainPlatform(driver)),
			);
			const snapshot = await Effect.runPromise(
				Effect.gen(function* () {
					const counters = yield* CounterAggregate;
					const views = yield* CounterSummaryView;
					yield* counters.send(
						new IncrementCounter({ aggregateId: counterId, delta: 0 }),
						{
							commandId: "drain-boot-touch",
						},
					);
					return Option.getOrThrow(
						yield* views.get(CounterAggregate.ref(counterId)),
					);
				}).pipe(Effect.provide(layer)),
			);
			expect(snapshot).toEqual({ total: 3, updates: 2 });
			const remaining = driver
				.prepare("SELECT COUNT(*) AS n FROM domain_outbox WHERE model_name = ?")
				.get("CounterDomain");
			expect(Number(remaining?.n)).toBe(0);
		} finally {
			driver.close();
		}
	});

	it("clears transactional outbox rows after aggregate commits deliver view updates", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-sqlite-domain-outbox-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "domain.sqlite");
		const counterId = CounterId.make("station-counter-outbox");
		const driver = createNodeSqliteDriver({ path: dbPath });
		try {
			const layer = CounterDomain.layer(Layer.empty).pipe(
				Layer.provide(createSqliteDomainPlatform(driver)),
			);
			await Effect.runPromise(
				Effect.gen(function* () {
					const counters = yield* CounterAggregate;
					yield* counters.send(
						new IncrementCounter({ aggregateId: counterId, delta: 2 }),
						{
							commandId: "cmd-outbox-1",
						},
					);
				}).pipe(Effect.provide(layer)),
			);
			const remaining = driver
				.prepare("SELECT COUNT(*) AS n FROM domain_outbox WHERE model_name = ?")
				.get("CounterDomain");
			expect(remaining).toBeDefined();
			expect(Number(remaining?.n)).toBe(0);
		} finally {
			driver.close();
		}
	});

	it("re-arms persisted schedules after SQLite restart", async () => {
		const dir = mkdtempSync(
			join(tmpdir(), "hobo-sqlite-domain-schedule-rearm-"),
		);
		tempDirs.push(dir);
		const dbPath = join(dir, "domain.sqlite");
		const counterId = CounterId.make("station-counter-schedule-rearm");

		const firstDriver = createNodeSqliteDriver({ path: dbPath });
		try {
			const firstLayer = CounterDomain.layer(Layer.empty).pipe(
				Layer.provide(createSqliteDomainPlatform(firstDriver)),
			);
			await Effect.runPromise(
				Effect.gen(function* () {
					const counters = yield* CounterAggregate;
					yield* counters.schedule(
						new IncrementCounter({ aggregateId: counterId, delta: 9 }),
						{ commandId: "rearm-tick", after: "300 millis" },
					);
				}).pipe(Effect.provide(firstLayer)),
			);
		} finally {
			firstDriver.close();
		}

		const reopenedDriver = createNodeSqliteDriver({ path: dbPath });
		try {
			const reopenedLayer = CounterDomain.layer(Layer.empty).pipe(
				Layer.provide(createSqliteDomainPlatform(reopenedDriver)),
			);
			const snapshot = await Effect.runPromise(
				Effect.gen(function* () {
					yield* Effect.sleep("500 millis");
					const views = yield* CounterSummaryView;
					return Option.getOrThrow(
						yield* views.get(CounterAggregate.ref(counterId)),
					);
				}).pipe(Effect.provide(reopenedLayer)),
			);
			expect(snapshot).toEqual({ total: 9, updates: 1 });
		} finally {
			reopenedDriver.close();
		}
	});

	it("persists scheduled commands across SQLite restarts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-sqlite-domain-schedule-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "domain.sqlite");
		const counterId = CounterId.make("station-counter-schedule");
		const driver = createNodeSqliteDriver({ path: dbPath });
		try {
			const layer = CounterDomain.layer(Layer.empty).pipe(
				Layer.provide(createSqliteDomainPlatform(driver)),
			);
			await Effect.runPromise(
				Effect.gen(function* () {
					const counters = yield* CounterAggregate;
					yield* counters.schedule(
						new IncrementCounter({ aggregateId: counterId, delta: 1 }),
						{ commandId: "tick", after: "60 seconds" },
					);
				}).pipe(Effect.provide(layer)),
			);
		} finally {
			driver.close();
		}

		const reopened = createNodeSqliteDriver({ path: dbPath });
		try {
			const row = reopened
				.prepare(
					"SELECT schedule_name, cancelled FROM domain_schedules WHERE instance_id = ?",
				)
				.get(counterId);
			expect(row).toBeDefined();
			expect(row?.schedule_name).toBe("tick");
			expect(Number(row?.cancelled)).toBe(0);
		} finally {
			reopened.close();
		}
	});

	it("delivers multi-aggregate policy chains without re-entrant outbox or aggregate lock deadlocks", async () => {
		const MirrorId = Schema.String.pipe(Schema.brand("MirrorId"));

		class MirrorRecorded extends Domain.Event("MirrorRecorded", {
			sourceId: CounterId,
			delta: Schema.Int,
		}) {}

		class RecordMirror extends Domain.Command("RecordMirror", {
			input: { aggregateId: MirrorId, sourceId: CounterId, delta: Schema.Int },
			events: [MirrorRecorded],
			rejects: [],
		}) {}

		class MirrorAggregate extends Domain.Aggregate("MirrorAggregate", {
			id: MirrorId,
			state: Schema.Struct({ mirrored: Schema.Int }),
			initial: { mirrored: 0 },
			keyOf: (command) => command.aggregateId,
			commands: [RecordMirror],
			decide: {
				RecordMirror: (_state, cmd) => [
					new MirrorRecorded({ sourceId: cmd.sourceId, delta: cmd.delta }),
				],
			},
			evolve: {
				MirrorRecorded: (state, event) => ({
					mirrored: state.mirrored + event.delta,
				}),
			},
		}) {}

		class MirrorView extends Domain.View("MirrorView", {
			from: [MirrorAggregate],
			key: MirrorAggregate,
			state: Schema.Struct({ mirrored: Schema.Int }),
			initial: { mirrored: 0 },
			evolve: {
				MirrorRecorded: (state, event) => ({
					mirrored: state.mirrored + event.delta,
				}),
			},
		}) {}

		class ForwardToMirrorPolicy extends Domain.Policy("ForwardToMirrorPolicy", {
			from: CounterAggregate,
			on: [Incremented],
		}) {}

		class EchoBackPolicy extends Domain.Policy("EchoBackPolicy", {
			from: MirrorAggregate,
			on: [MirrorRecorded],
		}) {}

		class ChainedDomain extends Domain.Model("ChainedDomain", {
			aggregates: [CounterAggregate, MirrorAggregate],
			views: [CounterSummaryView, MirrorView],
			policies: [ForwardToMirrorPolicy, EchoBackPolicy],
		}) {}

		const ForwardToMirrorPolicyLive = ForwardToMirrorPolicy.toLayer(
			Effect.gen(function* () {
				const mirrors = yield* MirrorAggregate;
				return Effect.fn(function* ({ source, event }) {
					if (event.delta <= 0) return;
					yield* mirrors
						.send(
							new RecordMirror({
								aggregateId: MirrorId.make(`mirror-${source.id}`),
								sourceId: source.id,
								delta: event.delta,
							}),
						)
						.pipe(Effect.asVoid);
				});
			}),
		);

		const EchoBackPolicyLive = EchoBackPolicy.toLayer(
			Effect.gen(function* () {
				const counters = yield* CounterAggregate;
				return Effect.fn(function* ({ event }) {
					yield* counters
						.send(
							new IncrementCounter({ aggregateId: event.sourceId, delta: 0 }),
						)
						.pipe(Effect.asVoid);
				});
			}),
		);

		const dir = mkdtempSync(join(tmpdir(), "hobo-sqlite-domain-policy-chain-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "chained.sqlite");
		const counterId = CounterId.make("counter-chain-1");
		const mirrorId = MirrorId.make(`mirror-${counterId}`);
		const driver = createNodeSqliteDriver({ path: dbPath });
		try {
			const layer = ChainedDomain.layer(
				Layer.mergeAll(ForwardToMirrorPolicyLive, EchoBackPolicyLive),
			).pipe(Layer.provideMerge(createSqliteDomainPlatform(driver)));

			const snapshots = await Effect.runPromise(
				Effect.gen(function* () {
					const counters = yield* CounterAggregate;
					const counterViews = yield* CounterSummaryView;
					const mirrorViews = yield* MirrorView;
					yield* counters.send(
						new IncrementCounter({ aggregateId: counterId, delta: 4 }),
						{
							commandId: "cmd-chain-1",
						},
					);
					const deliveries = yield* DomainDeliveries;
					for (const checkpoint of [
						{ stream: `CounterAggregate/${counterId}`, version: 1 },
						{ stream: `MirrorAggregate/${mirrorId}`, version: 1 },
						{ stream: `CounterAggregate/${counterId}`, version: 2 },
					]) {
						expect(
							yield* deliveries.awaitRun("ChainedDomain", checkpoint),
						).toEqual({ _tag: "Delivered" });
					}
					const counterSnapshot = Option.getOrThrow(
						yield* counterViews.get(CounterAggregate.ref(counterId)),
					);
					const mirrorSnapshot = Option.getOrThrow(
						yield* mirrorViews.get(MirrorAggregate.ref(mirrorId)),
					);
					return { counterSnapshot, mirrorSnapshot };
				}).pipe(Effect.provide(layer)),
			);

			expect(snapshots.counterSnapshot).toEqual({ total: 4, updates: 2 });
			expect(snapshots.mirrorSnapshot).toEqual({ mirrored: 4 });
			const remaining = driver
				.prepare("SELECT COUNT(*) AS n FROM domain_outbox WHERE model_name = ?")
				.get("ChainedDomain");
			expect(Number(remaining?.n)).toBe(0);
		} finally {
			driver.close();
		}
	});
	it("keeps a command committed when its policy fails, logs the cause, and redelivers the staged row on the next boot", async () => {
		class AuditIncrementPolicy extends Domain.Policy("AuditIncrementPolicy", {
			from: CounterAggregate,
			on: [Incremented],
		}) {}

		class AuditedDomain extends Domain.Model("AuditedDomain", {
			aggregates: [CounterAggregate],
			views: [CounterSummaryView],
			policies: [AuditIncrementPolicy],
		}) {}

		const audited: number[] = [];
		const failingAudit = AuditIncrementPolicy.toLayer(
			Effect.succeed(
				Effect.fn(function* () {
					return yield* Effect.die(new Error("audit sink unavailable"));
				}),
			),
		);
		const recordingAudit = AuditIncrementPolicy.toLayer(
			Effect.succeed(({ event }) =>
				Effect.sync(() => {
					audited.push(event.delta);
				}),
			),
		);
		const logged: string[] = [];
		const capture = Logger.layer([
			Logger.make((options) => {
				logged.push(
					`${options.logLevel} ${String(options.message)} ${Cause.pretty(options.cause)}`,
				);
			}),
		]);

		const dir = mkdtempSync(join(tmpdir(), "hobo-sqlite-domain-policy-fail-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "audited.sqlite");
		const counterId = CounterId.make("counter-policy-fail-1");
		const stagedRows = (driver: ReturnType<typeof createNodeSqliteDriver>) =>
			Number(
				driver
					.prepare(
						"SELECT COUNT(*) AS n FROM domain_outbox WHERE model_name = ?",
					)
					.get("AuditedDomain")?.n,
			);

		const firstBoot = createNodeSqliteDriver({ path: dbPath });
		try {
			const layer = AuditedDomain.layer(failingAudit).pipe(
				Layer.provideMerge(createSqliteDomainPlatform(firstBoot)),
			);
			const snapshot = await Effect.runPromise(
				Effect.gen(function* () {
					const counters = yield* CounterAggregate;
					const views = yield* CounterSummaryView;
					const deliveries = yield* DomainDeliveries;
					const receipt = yield* counters.send(
						new IncrementCounter({ aggregateId: counterId, delta: 5 }),
						{ commandId: "cmd-policy-fail-1" },
					);
					expect(yield* deliveries.awaitRun("AuditedDomain", receipt)).toEqual({
						_tag: "DeliveryPending",
						targets: ["AuditIncrementPolicy"],
					});
					return Option.getOrThrow(
						yield* views.get(CounterAggregate.ref(counterId)),
					);
				}).pipe(Effect.provide(Layer.merge(layer, capture))),
			);
			expect(snapshot).toEqual({ total: 5, updates: 1 });
			expect(stagedRows(firstBoot)).toBe(1);
			expect(
				logged.some(
					(line) =>
						line.includes("AuditIncrementPolicy") &&
						line.includes("audit sink unavailable"),
				),
			).toBe(true);
		} finally {
			firstBoot.close();
		}

		const secondBoot = createNodeSqliteDriver({ path: dbPath });
		try {
			const layer = AuditedDomain.layer(recordingAudit).pipe(
				Layer.provideMerge(createSqliteDomainPlatform(secondBoot)),
			);
			await Effect.runPromise(
				Effect.gen(function* () {
					const counters = yield* CounterAggregate;
					const deliveries = yield* DomainDeliveries;
					const receipt = yield* counters.send(
						new IncrementCounter({ aggregateId: counterId, delta: 0 }),
						{ commandId: "cmd-policy-fail-touch" },
					);
					expect(yield* deliveries.awaitRun("AuditedDomain", receipt)).toEqual({
						_tag: "Delivered",
					});
				}).pipe(Effect.provide(layer)),
			);
			expect(audited).toEqual([5, 0]);
			expect(stagedRows(secondBoot)).toBe(0);
		} finally {
			secondBoot.close();
		}
	});
});
