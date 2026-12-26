import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { type DurableEventStore, EVENTSTORE_LIMITS } from "@hobo/core";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	BuildSubject,
	DeltaRecordSchema,
	PolicyMode,
	PromotionState,
	SetOrigin,
	VerificationVerdict,
} from "../../src/_generated/cd_pb.js";
import {
	createTrailsMigrations,
	type DataMigrationRun,
	MIGRATION_LABEL,
	TRAILS_REASON,
} from "../../src/adapters/trails.js";
import { CD_DEFAULTS, CD_EVENTS } from "../../src/events.js";
import type { Outcome, RolloutStatus, SetId } from "../../src/ports.js";
import { createCampExecution } from "../../src/promotion/camp-execution.js";
import { PROMOTION_REASON } from "../../src/promotion/index.js";
import { keepSetCommand } from "../../src/service/index.js";
import { pipelineNode, resolvedFor, unfinished } from "./doubles.js";
import { type HarnessOptions, harness } from "./harness.js";
import { camp, fid, OPERATOR, pid, TENANT } from "./store.js";

const DEV = camp("dev-1");
const PROD = camp("dev-2");

let dir: string;
let first: ReturnType<typeof createRuntimeLocalEventStore>;
let second: ReturnType<typeof createRuntimeLocalEventStore>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "hobo-cd-camp-execution-"));
	first = createRuntimeLocalEventStore({ dataDir: dir });
	second = createRuntimeLocalEventStore({ dataDir: dir });
});

afterEach(() => {
	vi.restoreAllMocks();
	first.close();
	second.close();
	rmSync(dir, { recursive: true, force: true });
});

function fixture(options: HarnessOptions = {}) {
	const h = harness(options);
	for (const build of ["f0", "f1"]) h.build.add(build);
	for (const id of [DEV, PROD])
		h.desired.seed(id, "f0", resolvedFor(id, "alpha", "f0"));
	const promote = (store: DurableEventStore, targets = [DEV]) =>
		h
			.withStore(store)
			.promote(
				{ buildId: fid("f1"), targets, idempotencyKey: "camp-promotion" },
				h.ctx(),
			);
	const rollback = (
		store: DurableEventStore,
		idempotencyKey: string,
		toSetId?: SetId,
	) =>
		h.withStore(store).rollback(
			{
				campId: DEV,
				reason: "restore",
				idempotencyKey,
				...(toSetId !== undefined && { toSetId }),
			},
			h.ctx(),
		);
	return { h, promote, rollback };
}

function gated<A extends unknown[], R>(effect: (...args: A) => Promise<R>) {
	let open = () => {};
	let enter = () => {};
	let repeat = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	const repeated = new Promise<void>((resolve) => {
		repeat = resolve;
	});
	let calls = 0;
	return {
		open,
		entered,
		repeated,
		async run(...args: A): Promise<R> {
			calls += 1;
			if (calls === 1) {
				enter();
				await opened;
			} else repeat();
			return effect(...args);
		},
	};
}

function expectConflict<T>(
	result: Outcome<T>,
	code: string = PROMOTION_REASON.journalConflict,
) {
	expect(result.ok).toBe(false);
	if (!result.ok) expect(result.reasons[0]?.code).toBe(code);
}

function accepted<T>(result: Outcome<T>): T {
	if (!result.ok)
		throw new Error(result.reasons.map((r) => r.message).join("; "));
	return result.value;
}

async function interruptAfter<T>(
	{ h }: ReturnType<typeof fixture>,
	effect: "open" | "apply" | "bind",
	start: () => Promise<T>,
) {
	let enter = () => {};
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	const stop = async <R>(done: Promise<R>): Promise<R> => {
		await done;
		enter();
		return new Promise<R>(() => {});
	};
	const open = h.desired.open.bind(h.desired);
	const apply = h.desired.apply.bind(h.desired);
	const bind = h.campPolicy.bind.bind(h.campPolicy);
	if (effect === "open")
		vi.spyOn(h.desired, "open").mockImplementationOnce((delta) =>
			stop(open(delta)),
		);
	else if (effect === "apply")
		vi.spyOn(h.desired, "apply").mockImplementationOnce((input) =>
			stop(apply(input)),
		);
	else
		vi.spyOn(h.campPolicy, "bind").mockImplementationOnce((input) =>
			stop(bind(input)),
		);
	const stalled = start();
	await Promise.race([
		entered,
		stalled.then(() => Promise.reject(new Error(`${effect} never ran`))),
	]);
	h.clock.advance(CD_DEFAULTS.leaseTtlMs);
}

async function drivenPromotion(
	{ h }: ReturnType<typeof fixture>,
	store: DurableEventStore,
	build = "f1",
	idempotencyKey = "driven",
) {
	const service = h.withStore(store);
	const { promotionId } = accepted(
		await service.promote(
			{
				buildId: fid(build),
				targets: [DEV],
				idempotencyKey,
				driverOnly: true,
			},
			h.ctx(),
		),
	);
	await service.tick(h.ctx(), {
		promotionId: pid(promotionId),
		allowDriverOnly: true,
	});
	return service.get(pid(promotionId));
}

async function promoteNext({ h }: ReturnType<typeof fixture>, target = DEV) {
	h.build.add("f2");
	return accepted(
		await h
			.withStore(second)
			.promote(
				{ buildId: fid("f2"), targets: [target], idempotencyKey: "next" },
				h.ctx(),
			),
	);
}

function promoteRail(
	{ h }: ReturnType<typeof fixture>,
	store: DurableEventStore,
) {
	h.pipelines.define(
		"rail",
		[
			pipelineNode("inform", {
				campIds: [DEV],
				policyMode: PolicyMode.INFORM,
			}),
		],
		BuildSubject.RAIL,
	);
	h.build.add("r1", { subject: BuildSubject.RAIL });
	h.pipelines.makeAvailable("rail", "inform", "r1");
	return h.withStore(store).promote(
		{
			buildId: fid("r1"),
			targets: [DEV],
			idempotencyKey: "rail",
			pipeline: "rail",
			node: "inform",
		},
		h.ctx(),
	);
}

async function typesOf(store: DurableEventStore, promotionId: string) {
	const types: string[] = [];
	for await (const event of store.read(`cd-promotion-${promotionId}`))
		types.push(event.type);
	return types;
}

async function interruptedRollout(f: ReturnType<typeof fixture>) {
	vi.spyOn(f.h.rollouts, "plan").mockRejectedValueOnce(new Error("offline"));
	const promoted = await f.promote(first);
	if (!promoted.ok) throw new Error("fixture promotion refused");
	expect(promoted.value.state).toBe(PromotionState.ROLLING_OUT);
	return promoted.value.promotionId;
}

it("runs one drive when two connections advance the same promotion", async () => {
	const f = fixture();
	const promotionId = await interruptedRollout(f);
	const run = gated(f.h.rollouts.run.bind(f.h.rollouts));
	vi.spyOn(f.h.rollouts, "run").mockImplementation(run.run);

	const winner = f.h.withStore(first).tick(f.h.ctx());
	await run.entered;
	const loser = f.h.withStore(second).tick(f.h.ctx());
	await Promise.race([loser, run.repeated]);
	run.open();
	await Promise.all([winner, loser]);

	expect(f.h.rollouts.plans).toHaveLength(1);
	expect(f.h.verification.started).toHaveLength(1);
	expect(await typesOf(second, promotionId)).not.toContain(
		CD_EVENTS.EnvPromoteRejected,
	);
	const record = await f.h.withStore(second).get(pid(promotionId));
	expect(record?.state).toBe(PromotionState.PROMOTED);
});

it("admits one of two rollback keys on a Camp with a promotion in flight", async () => {
	const f = fixture();
	f.h.verification.pending = true;
	expect((await f.promote(first)).ok).toBe(true);
	const stop = gated(f.h.rollouts.rollback.bind(f.h.rollouts));
	const effect = vi
		.spyOn(f.h.rollouts, "rollback")
		.mockImplementation(stop.run);

	const winner = f.rollback(first, "one");
	await stop.entered;
	const loser = f.rollback(second, "two");
	await Promise.race([loser, stop.repeated]);
	stop.open();
	const [won, lost] = await Promise.all([winner, loser]);

	expect(effect).toHaveBeenCalledTimes(1);
	expect(won.ok).toBe(true);
	expectConflict(lost, PROMOTION_REASON.campHeld);
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f0");
});

it("admits one of two rollback keys on a Rail Camp", async () => {
	const f = fixture();
	const { h, rollback } = f;
	expect((await promoteRail(f, first)).ok).toBe(true);
	const restore = gated(h.campPolicy.restore.bind(h.campPolicy));
	const effect = vi
		.spyOn(h.campPolicy, "restore")
		.mockImplementation(restore.run);

	const winner = rollback(first, "one");
	await restore.entered;
	const loser = rollback(second, "two");
	await Promise.race([loser, restore.repeated]);
	restore.open();
	const [won, lost] = await Promise.all([winner, loser]);

	expect(effect).toHaveBeenCalledTimes(1);
	expect(won.ok).toBe(true);
	expectConflict(lost, PROMOTION_REASON.campHeld);
});

it("refuses a rollback while a promotion runs an effect on the Camp", async () => {
	const f = fixture();
	const run = gated(f.h.rollouts.run.bind(f.h.rollouts));
	vi.spyOn(f.h.rollouts, "run").mockImplementation(run.run);

	const promotion = f.promote(first);
	await run.entered;
	const rolled = await f.rollback(second, "during");
	run.open();
	const promoted = await promotion;

	expectConflict(rolled, PROMOTION_REASON.campHeld);
	expect(promoted.ok && promoted.value.state).toBe(PromotionState.PROMOTED);
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f1");
	expect((await f.rollback(second, "during")).ok).toBe(true);
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f0");
});

it("fences a stalled drive after its promotion is resumed elsewhere", async () => {
	const f = fixture();
	const run = gated(f.h.rollouts.run.bind(f.h.rollouts));
	vi.spyOn(f.h.rollouts, "run").mockImplementation(run.run);

	const stalled = f.promote(first);
	await run.entered;
	f.h.clock.advance(CD_DEFAULTS.leaseTtlMs);
	expectConflict(await f.rollback(second, "in-doubt"));
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f1");

	f.h.verification.pending = true;
	await f.h.withStore(second).tick(f.h.ctx());
	expect(f.h.verification.started).toHaveLength(1);
	const before = second.getStreamHead?.(`cd-execution-${DEV}`);
	run.open();
	const resumed = await stalled;
	expect(resumed.ok && resumed.value.state).toBe(PromotionState.VERIFYING);
	expect(f.h.verification.started).toHaveLength(1);
	expect(second.getStreamHead?.(`cd-execution-${DEV}`)).toEqual(before);

	expect((await f.rollback(second, "after-resume")).ok).toBe(true);
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f0");
});

it("stops an interrupted promotion when a reviewed rollback replaces it", async () => {
	const f = fixture();
	const base = await f.h.desired.current(DEV);
	const apply = f.h.desired.apply.bind(f.h.desired);
	const acknowledged = gated(async () => {});
	vi.spyOn(f.h.desired, "apply").mockImplementation(async (input) => {
		const applied = await apply(input);
		if (applied.ok && applied.value.buildId === "f1") await acknowledged.run();
		return applied;
	});

	const stalled = f.promote(first);
	await acknowledged.entered;
	f.h.clock.advance(CD_DEFAULTS.leaseTtlMs);
	const reviewed = await f.rollback(second, "reviewed", base?.setId as SetId);
	expect(reviewed.ok).toBe(true);
	acknowledged.open();
	const stopped = await stalled;
	expect(stopped.ok && stopped.value.state).toBe(PromotionState.FAILED);

	await f.h.withStore(second).tick(f.h.ctx());
	expect(f.h.rollouts.plans).toHaveLength(0);
	expect(f.h.verification.started).toHaveLength(0);
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f0");
});

it("stops a promotion that began after the first page of the journal", async () => {
	const batch = EVENTSTORE_LIMITS.maxBatchEvents;
	for (let seq = 0; seq < EVENTSTORE_LIMITS.maxReadPage; seq += batch)
		await first.append(
			"host-status",
			Array.from({ length: batch }, () => ({
				type: "deployment.StatusObserved",
				data: {},
			})),
			{ expectedSeq: seq, actor: OPERATOR, tenant: TENANT },
		);
	const f = fixture();
	const promotionId = await interruptedRollout(f);
	const current = await f.h.desired.current(DEV);
	accepted(await f.rollback(second, "undo", current?.setId as SetId));
	expect(await typesOf(second, promotionId)).toContain(
		CD_EVENTS.EnvPromoteRejected,
	);
});

it("holds a Camp in doubt after a rollback loses its result until a reviewed Set is named", async () => {
	const f = fixture();
	expect((await f.promote(first)).ok).toBe(true);
	const lossy: DurableEventStore = {
		...first,
		append: async (stream, events, opts) => {
			if (events.some((event) => event.type === CD_EVENTS.EnvPromoteRolledBack))
				throw new Error("result unavailable");
			return first.append(stream, events, opts);
		},
	};
	expectConflict(await f.rollback(lossy, "lost"));
	const restored = await f.h.desired.current(DEV);
	expect(restored?.buildId).toBe("f0");

	expectConflict(await f.rollback(second, "lost"));
	expectConflict(await f.rollback(second, "unreviewed"));
	expect((await f.h.desired.current(DEV))?.setId).toBe(restored?.setId);

	const reviewed = await f.rollback(
		second,
		"reviewed",
		restored?.setId as SetId,
	);
	expect(reviewed.ok).toBe(true);
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f0");
});

it("compensates a contended Camp of a failed group on a later tick", async () => {
	const f = fixture();
	f.h.verification.verdictByCamp.set(PROD, VerificationVerdict.FAIL);
	const execution = createCampExecution({ store: second, tenant: TENANT });
	const start = f.h.verification.start.bind(f.h.verification);
	let release = async () => {};
	vi.spyOn(f.h.verification, "start").mockImplementation(async (input) => {
		if (input.campId === PROD) {
			const held = await execution.acquire(
				{ campId: DEV, operation: "rollback:elsewhere" },
				f.h.ctx(),
			);
			if (!held.ok) throw new Error("fixture claim refused");
			release = () => held.claim.release("settled");
		}
		return start(input);
	});

	const promoted = await f.promote(first, [DEV, PROD]);
	if (!promoted.ok) throw new Error("fixture promotion refused");
	expect((await f.h.desired.current(PROD))?.buildId).toBe("f0");
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f1");

	await release();
	await f.h.withStore(second).tick(f.h.ctx());
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f0");
	const types = await typesOf(second, promoted.value.promotionId);
	expect(types.filter((t) => t === CD_EVENTS.EnvPromoteRejected)).toHaveLength(
		2,
	);
	expect(types.at(-1)).toBe("saga.Completed");
});

it.each(["open", "apply"] as const)(
	"tears down an expired preview whose promotion stopped after %s",
	async (effect) => {
		const f = fixture();
		const ttlMs = CD_DEFAULTS.leaseTtlMs;
		await interruptAfter(f, effect, () =>
			f.h.withStore(first).createPreview(
				{
					buildId: fid("f1"),
					sourceCampId: DEV,
					ttlMs,
					idempotencyKey: "preview",
				},
				f.h.ctx(),
			),
		);
		const [preview] = await f.h.withStore(second).listPreviews();
		if (!preview) throw new Error("fixture preview missing");

		const expired = await f.h.withStore(second).expirePreviews(f.h.ctx());

		expect(expired.map(({ campId }) => campId)).toEqual([preview.campId]);
		const current = await f.h.desired.current(camp(preview.campId));
		expect(current?.origin).toBe(
			effect === "apply" ? SetOrigin.TEARDOWN : undefined,
		);
	},
);

it("lets a newer promotion replace an interrupted driver-only promotion that applied nothing", async () => {
	const f = fixture();
	await interruptAfter(f, "open", () => drivenPromotion(f, first));

	const newer = await promoteNext(f);

	expect(newer.state).toBe(PromotionState.PROMOTED);
	const states = (await f.h.withStore(second).list()).map((r) => r.state);
	expect(states).toEqual([PromotionState.PROMOTED, PromotionState.SUPERSEDED]);
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f2");
});

async function stoppedDriver(f: ReturnType<typeof fixture>) {
	f.h.rollouts.status = "running";
	const stopped = await drivenPromotion(f, first);
	expect(stopped?.state).toBe(PromotionState.ROLLING_OUT);
	const [plan] = f.h.rollouts.plans;
	const get = f.h.rollouts.get.bind(f.h.rollouts);
	return (status: RolloutStatus) => {
		f.h.rollouts.status = "promoted";
		vi.spyOn(f.h.rollouts, "get").mockImplementation(async (id) => {
			const snapshot = await get(id);
			return snapshot && id === plan?.rolloutId
				? { ...snapshot, status }
				: snapshot;
		});
	};
}

it.each(["promoted", "failed", "rolled-back"] as const)(
	"replaces a driver-only promotion whose driver stopped, once its rollout is %s",
	async (status) => {
		const f = fixture();
		const end = await stoppedDriver(f);
		f.h.build.add("f2");

		const waiting = await drivenPromotion(f, second, "f2", "newer");
		expect(waiting?.state).toBe(PromotionState.QUEUED);
		expect((await f.h.desired.current(DEV))?.buildId).toBe("f1");

		end(status);
		const newer = await drivenPromotion(f, second, "f2", "newer");

		expect(newer?.state).toBe(PromotionState.PROMOTED);
		const states = (await f.h.withStore(second).list()).map((r) => r.state);
		expect(states).toEqual([
			PromotionState.PROMOTED,
			PromotionState.SUPERSEDED,
		]);
		expect((await f.h.desired.current(DEV))?.buildId).toBe("f2");
	},
);

it("keeps a stopped driver-only promotion in place against an ordinary promotion", async () => {
	const f = fixture();
	const end = await stoppedDriver(f);
	end("promoted");

	expect((await promoteNext(f)).state).toBe(PromotionState.QUEUED);
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f1");
});

it("clears the Delta a stopped rollout opened when the operator keeps the current Set", async () => {
	const f = fixture();
	await stoppedDriver(f);
	const current = await f.h.desired.current(DEV);
	if (!current) throw new Error("fixture has no current Set");
	const stop = f.h.rollouts.rollback.bind(f.h.rollouts);
	vi.spyOn(f.h.rollouts, "rollback").mockImplementation(async (input) => {
		await f.h.desired.open(
			create(DeltaRecordSchema, {
				deltaId: "delta-rollback-stopped",
				campId: DEV,
				buildId: "f0",
				baseSetId: current.setId,
				intent: "rollback",
			}),
		);
		return stop(input);
	});

	accepted(await f.rollback(second, "keep", current.setId as SetId));

	expect((await f.h.desired.current(DEV))?.setId).toBe(current.setId);
	expect(await f.h.desired.pending(DEV)).toBeUndefined();
	f.h.rollouts.status = "promoted";
	f.h.build.add("f2");
	const next = await drivenPromotion(f, second, "f2", "newer");
	expect(next?.state).toBe(PromotionState.PROMOTED);
});

it("clears a Delta the stopped rollout opens after the operator kept the Set", async () => {
	const f = fixture();
	await stoppedDriver(f);
	const current = await f.h.desired.current(DEV);
	if (!current) throw new Error("fixture has no current Set");
	const late = (deltaId: string, baseSetId: string) =>
		f.h.desired.open(
			create(DeltaRecordSchema, {
				deltaId,
				campId: DEV,
				buildId: "f0",
				baseSetId,
				intent: "rollback",
			}),
		);
	accepted(await f.rollback(second, "keep", current.setId as SetId));
	accepted(await late("delta-rollback-late", current.setId));
	f.h.rollouts.status = "promoted";
	f.h.build.add("f2");

	const next = await drivenPromotion(f, second, "f2", "newer");

	expect(next?.state).toBe(PromotionState.PROMOTED);
	const replaced = await f.h.desired.current(DEV);
	accepted(await late("delta-rollback-unhandled", replaced?.setId ?? ""));
	f.h.build.add("f3");
	const blocked = await drivenPromotion(f, second, "f3", "newest");
	expect(blocked?.state).not.toBe(PromotionState.PROMOTED);
	expect((await f.h.desired.pending(DEV))?.deltaId).toBe(
		"delta-rollback-unhandled",
	);
});

it("restores a Set with the same contents after a stopped rollout opened its Delta", async () => {
	const f = fixture();
	const seeded = await f.h.desired.current(DEV);
	if (!seeded) throw new Error("fixture has no seeded Set");
	const twin = f.h.desired.seed(DEV, "f0", await f.h.desired.resolved(seeded));
	accepted(
		await f.h.desired.open(
			create(DeltaRecordSchema, {
				deltaId: "delta-rollback-stopped",
				campId: DEV,
				buildId: "f0",
				baseSetId: twin.setId,
				intent: "rollback",
			}),
		),
	);

	accepted(await f.rollback(second, "twin", seeded.setId as SetId));

	expect(await f.h.desired.pending(DEV)).toBeUndefined();
	expect((await f.h.desired.current(DEV))?.predecessorSetId).toBe(twin.setId);
});

it("resumes a promotion that applied its Delta and stopped before recording it", async () => {
	const f = fixture();
	await interruptAfter(f, "apply", () => drivenPromotion(f, first));
	const service = f.h.withStore(second);
	const newer = await promoteNext(f);
	expect(newer.state).toBe(PromotionState.QUEUED);
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f1");

	await service.tick(f.h.ctx(), { allowDriverOnly: true });

	const states = (await service.list()).map((r) => r.state);
	expect(states).toEqual([PromotionState.PROMOTED, PromotionState.PROMOTED]);
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f2");
});

it("ticks the remaining promotions when one cannot be compensated", async () => {
	const f = fixture();
	f.h.verification.verdictByCamp.set(DEV, VerificationVerdict.FAIL);
	await interruptedRollout(f);
	vi.spyOn(f.h.rollouts, "plan").mockRejectedValueOnce(new Error("offline"));
	const other = await promoteNext(f, PROD);
	vi.spyOn(f.h.rollouts, "rollback").mockRejectedValue(new Error("offline"));

	const service = f.h.withStore(second);
	await service.tick(f.h.ctx());

	const record = await service.get(pid(other.promotionId));
	expect(record?.state).toBe(PromotionState.PROMOTED);
});

it("keeps a driven promotion going when a newer driver-only request arrives that no driver runs", async () => {
	const f = fixture();
	f.h.build.add("f2");
	const service = f.h.withStore(first);
	const request = async (build: string, idempotencyKey: string) =>
		accepted(
			await service.promote(
				{
					buildId: fid(build),
					targets: [DEV],
					idempotencyKey,
					driverOnly: true,
				},
				f.h.ctx(),
			),
		);
	const driven = await request("f1", "new-plan");
	const late = await request("f2", "stopped-plan");
	const drive = (promotionId: string) =>
		service.tick(f.h.ctx(), { promotionId, allowDriverOnly: true });

	await drive(driven.promotionId);

	expect((await f.h.desired.current(DEV))?.buildId).toBe("f1");
	expect((await service.get(driven.promotionId))?.state).not.toBe(
		PromotionState.SUPERSEDED,
	);
	expect((await service.get(late.promotionId))?.state).not.toBe(
		PromotionState.SUPERSEDED,
	);
});

it("admits a newer promotion after a driver-only promotion stopped right after it was promoted", async () => {
	const f = fixture();
	let promoted = false;
	const unreleased: DurableEventStore = {
		...first,
		append: async (stream, events, opts) => {
			if (promoted) throw new Error("append offline");
			promoted = events.some((event) => event.type === CD_EVENTS.EnvPromoted);
			return first.append(stream, events, opts);
		},
	};
	await drivenPromotion(f, unreleased);
	f.h.clock.advance(CD_DEFAULTS.leaseTtlMs);

	expect((await promoteNext(f)).state).toBe(PromotionState.PROMOTED);
});

it("keeps the Delta of a waiting promotion open during another rollback", async () => {
	const f = fixture();
	accepted(await f.promote(first));
	f.h.build.add("f2");
	accepted(
		await f.h.withStore(first).promote(
			{
				buildId: fid("f2"),
				targets: [DEV],
				idempotencyKey: "waiting",
				proposal: true,
			},
			f.h.ctx(),
		),
	);
	const waiting = await f.h.desired.pending(DEV);
	expect(waiting?.buildId).toBe("f2");

	expectConflict(await f.rollback(second, "during"), "delta-overlap");

	expect(await f.h.desired.pending(DEV)).toEqual(waiting);
});

it("keeps the current Set with the printed command after a restore that used the operation as its key", async () => {
	const f = fixture();
	const { h } = f;
	const operationId = `sha256:${"a".repeat(64)}`;
	const { promotionId } = accepted(await f.promote(first));
	await h.withStore(first).tick(h.ctx(), { promotionId });
	const older = (await h.desired.current(DEV))?.predecessorSetId;
	if (!older) throw new Error("The promotion replaced no Set");
	await interruptAfter(f, "open", () => f.rollback(first, operationId, older));
	const current = await h.desired.current(DEV);
	const command = keepSetCommand({
		campId: DEV,
		currentSetId: current?.setId,
		operationId,
		rolloutStatus: "UNKNOWN_OUTCOME",
	});
	const key = command?.split(" ").at(-1);
	if (!key || !current) throw new Error("No command was offered");
	const keep = (idempotencyKey: string) =>
		h.withStore(second).rollback(
			{
				campId: DEV,
				reason: "unknown-outcome",
				toSetId: current.setId,
				idempotencyKey,
			},
			h.ctx(),
		);

	expectConflict(await keep(operationId), PROMOTION_REASON.idempotencyReused);
	accepted(await keep(key));

	expect((await h.desired.current(DEV))?.setId).toBe(current.setId);
});

it("replaces the Delta an interrupted rollback left open", async () => {
	const f = fixture();
	const base = await f.h.desired.current(DEV);
	accepted(await f.promote(first));
	await interruptAfter(f, "open", () => f.rollback(first, "interrupted"));
	expectConflict(await f.rollback(second, "relative"));

	accepted(await f.rollback(second, "reviewed", base?.setId as SetId));

	expect((await f.h.desired.current(DEV))?.buildId).toBe("f0");
});

it("resumes a stopped rollback with its own key when it names its Set and the base is unchanged", async () => {
	const f = fixture();
	const base = await f.h.desired.current(DEV);
	accepted(await f.promote(first));
	const named = (store: DurableEventStore) =>
		f.rollback(store, "stopped", base?.setId as SetId);
	await interruptAfter(f, "open", () => named(first));
	const apply = vi.spyOn(f.h.desired, "apply");

	accepted(await named(second));

	expect(apply).toHaveBeenCalledTimes(1);
	const restored = await f.h.desired.current(DEV);
	expect(restored?.buildId).toBe("f0");
	accepted(await named(second));
	expect(apply).toHaveBeenCalledTimes(1);
	expect((await f.h.desired.current(DEV))?.setId).toBe(restored?.setId);
});

it.each([
	{ stage: "open", named: false },
	{ stage: "apply", named: true },
] as const)(
	"refuses the key of a rollback stopped after $stage (Set named: $named)",
	async ({ stage, named }) => {
		const f = fixture();
		const base = await f.h.desired.current(DEV);
		accepted(await f.promote(first));
		const rollback = (store: DurableEventStore) =>
			f.rollback(store, "stopped", named ? (base?.setId as SetId) : undefined);
		await interruptAfter(f, stage, () => rollback(first));
		const stopped = await f.h.desired.current(DEV);

		expectConflict(await rollback(second));

		expect((await f.h.desired.current(DEV))?.setId).toBe(stopped?.setId);
	},
);

it.each(["resumed", "replaced"] as const)(
	"stops the promotion a stopped rollback had replaced once that rollback is %s",
	async (next) => {
		const f = fixture();
		const base = (await f.h.desired.current(DEV))?.setId as SetId;
		accepted(await f.promote(first));
		const bad = (await f.h.desired.current(DEV))?.setId as SetId;
		f.h.build.add("f2");
		await interruptAfter(f, "open", () =>
			f.h
				.withStore(first)
				.promote(
					{ buildId: fid("f2"), targets: [DEV], idempotencyKey: "bad" },
					f.h.ctx(),
				),
		);
		await interruptAfter(f, "open", () => f.rollback(first, "stopped", base));

		accepted(
			await f.rollback(
				second,
				next === "resumed" ? "stopped" : "replacement",
				base,
			),
		);
		await f.h.withStore(second).tick(f.h.ctx());

		const current = await f.h.desired.current(DEV);
		expect(current?.buildId).toBe("f0");
		expect(current?.predecessorSetId).toBe(bad);
		const states = (await f.h.withStore(second).list()).map((r) => r.state);
		expect(states.at(0)).toBe(PromotionState.ROLLED_BACK);
		expect(states).toContain(PromotionState.FAILED);
		expect(states).not.toContain(PromotionState.REQUESTED);
	},
);

it("resumes a stopped rollback whose Delta a refused rollback dropped", async () => {
	const f = fixture();
	const base = (await f.h.desired.current(DEV))?.setId as SetId;
	accepted(await f.promote(first));
	await interruptAfter(f, "open", () => f.rollback(first, "stopped", base));
	vi.spyOn(f.h.gate, "evaluate").mockRejectedValueOnce(
		new Error("gate offline"),
	);
	await f.rollback(second, "other", base).catch(() => undefined);
	expect((await f.h.desired.pending(DEV))?.buildId).toBe("f0");

	accepted(await f.rollback(second, "stopped", base));

	expect((await f.h.desired.current(DEV))?.buildId).toBe("f0");
});

it("refuses the key of a stopped rollback after a newer decision kept the current Set", async () => {
	const f = fixture();
	const base = (await f.h.desired.current(DEV))?.setId as SetId;
	accepted(await f.promote(first));
	const kept = (await f.h.desired.current(DEV))?.setId as SetId;
	await interruptAfter(f, "open", () => f.rollback(first, "stopped", base));
	accepted(await f.rollback(second, "keep", kept));

	expectConflict(await f.rollback(second, "stopped", base));
	const unreleased: DurableEventStore = {
		...first,
		append: async (stream, events, opts) => {
			if (events.some((event) => event.type === "saga.Completed"))
				throw new Error("append offline");
			return first.append(stream, events, opts);
		},
	};
	expectConflict(await f.rollback(unreleased, "stopped", base));
	f.h.clock.advance(CD_DEFAULTS.leaseTtlMs);
	expectConflict(await f.rollback(second, "stopped", base));

	expect((await f.h.desired.current(DEV))?.setId).toBe(kept);
});

it("keeps a rollback result when its claim cannot be released", async () => {
	const f = fixture();
	accepted(await f.promote(first));
	let recorded = false;
	const lossy: DurableEventStore = {
		...first,
		append: async (stream, events, opts) => {
			const result = await first.append(stream, events, opts);
			recorded ||= events.some(
				(event) => event.type === CD_EVENTS.EnvPromoteRolledBack,
			);
			return result;
		},
		getStreamHead: (stream) => {
			if (recorded && stream === `cd-execution-${DEV}`)
				throw new Error("read offline");
			return first.getStreamHead?.(stream);
		},
	};

	const rolled = accepted(await f.rollback(lossy, "unreleased"));

	expect(rolled.state).toBe(PromotionState.ROLLED_BACK);
});

it("remembers every operation that ever claimed a Camp", async () => {
	const { h } = fixture();
	const execution = createCampExecution({ store: first, tenant: TENANT });
	const other = createCampExecution({ store: second, tenant: TENANT });
	const claim = async (operation: "rollback:one" | "rollback:two") => {
		const acquired = await execution.acquire(
			{ campId: DEV, operation },
			h.ctx(),
		);
		if (!acquired.ok) throw new Error("The Camp should be free");
		await acquired.claim.release("settled");
	};
	expect(await other.claimed(DEV, "rollback:one")).toBe(false);
	await claim("rollback:one");
	await claim("rollback:two");
	expect(await other.claimed(DEV, "rollback:one")).toBe(true);
	expect(await other.claimed(DEV, "rollback:other")).toBe(false);
	expect(await other.claimed(PROD, "rollback:one")).toBe(false);
});

it("renews a claim again after a renewal fails", async () => {
	const { h } = fixture();
	let offline = false;
	const flaky: DurableEventStore = {
		...first,
		append: async (...input) => {
			if (offline) throw new Error("append offline");
			return first.append(...input);
		},
	};
	const operation = "rollback:renewing" as const;
	const held = await createCampExecution({
		store: flaky,
		tenant: TENANT,
	}).acquire({ campId: DEV, operation }, h.ctx());
	if (!held.ok) throw new Error("fixture claim refused");
	h.clock.advance(CD_DEFAULTS.leaseRenewMs);
	offline = true;
	await held.claim.fence().catch(() => undefined);
	offline = false;
	await held.claim.fence();
	h.clock.advance(CD_DEFAULTS.leaseTtlMs - 1);

	const other = await createCampExecution({
		store: second,
		tenant: TENANT,
	}).acquire({ campId: DEV, operation: "rollback:other" }, h.ctx());

	expect(other).toEqual({
		ok: false,
		contention: { state: "held", operation },
	});
});

it("reports a claim store outage as an error and accepts a claim that was written", async () => {
	const f = fixture();
	accepted(await f.promote(first));
	const failing = (written: boolean): DurableEventStore => ({
		...first,
		append: async (stream, events, opts) => {
			if (stream !== `cd-execution-${DEV}`)
				return first.append(stream, events, opts);
			if (written) await first.append(stream, events, opts);
			throw new Error("append offline");
		},
	});

	await expect(f.rollback(failing(false), "outage")).rejects.toThrow(
		"append offline",
	);
	accepted(await f.rollback(failing(true), "outage"));

	expect((await f.h.desired.current(DEV))?.buildId).toBe("f0");
});

it.each(["gate", "rollout", "apply"] as const)(
	"leaves a Camp in doubt only for a rollback effect that may have landed (%s fails)",
	async (stop) => {
		const f = fixture();
		f.h.verification.pending = stop === "rollout";
		accepted(await f.promote(first));
		const offline = new Error("offline");
		if (stop === "gate")
			vi.spyOn(f.h.gate, "evaluate").mockRejectedValueOnce(offline);
		if (stop === "rollout")
			vi.spyOn(f.h.rollouts, "rollback").mockRejectedValueOnce(offline);
		if (stop === "apply")
			vi.spyOn(f.h.desired, "apply").mockRejectedValueOnce(offline);
		await expect(f.rollback(first, "stopped")).rejects.toThrow("offline");

		const next = await f.rollback(second, "next");

		if (stop === "gate") expect(next.ok).toBe(true);
		else expectConflict(next);
		expect((await f.h.desired.current(DEV))?.buildId).toBe(
			stop === "gate" ? "f0" : "f1",
		);
	},
);

it.each([
	{ landed: true, named: true },
	{ landed: true, named: false },
	{ landed: false, named: true },
])(
	"unbinds an interrupted Rail before a reviewed rollback stops it (landed: $landed, Set named: $named)",
	async ({ landed, named }) => {
		const f = fixture();
		const { h } = f;
		if (landed) await interruptAfter(f, "bind", () => promoteRail(f, first));
		else {
			const gate = gated(h.gate.evaluate.bind(h.gate));
			vi.spyOn(h.gate, "evaluate").mockImplementation(gate.run);
			promoteRail(f, first);
			await gate.entered;
			h.clock.advance(CD_DEFAULTS.leaseTtlMs);
		}
		const railId = (await h.withStore(second).list()).at(0)?.promotionId ?? "";
		const base = await h.desired.current(DEV);
		if (!base) throw new Error("fixture Set missing");

		const rolled = await h.withStore(second).rollback(
			{
				campId: DEV,
				reason: "restore",
				idempotencyKey: "reviewed",
				expectedCurrentSetId: base.setId as SetId,
				...(named && { toSetId: base.setId as SetId }),
			},
			h.ctx(),
		);

		expect(rolled.ok).toBe(true);
		expect((await h.campPolicy.binding(DEV))?.candidateRailDigest ?? "").toBe(
			"",
		);
		expect((await h.withStore(second).get(pid(railId)))?.state).toBe(
			PromotionState.FAILED,
		);
		expect((await h.desired.current(DEV))?.buildId).toBe("f0");
	},
);

it.each([
	{ phase: "expand", stop: "holds" },
	{ phase: "contract", stop: "holds" },
	{ phase: "expand", stop: "cannot run" },
	{ phase: "contract", stop: "cannot run" },
] as const)(
	"writes nothing while Trails $stop the $phase phase, then resumes it",
	async ({ phase, stop }) => {
		let held = true;
		const execute = vi.fn(
			async (input: { phase: string }): Promise<DataMigrationRun> => {
				if (!held || input.phase !== phase)
					return {
						status: "completed",
						dualWindowOpen: false,
						blockedReasons: [],
					};
				if (stop === "cannot run") throw new Error("connection terminated");
				return {
					status: "held",
					dualWindowOpen: false,
					blockedReasons: ["reader"],
				};
			},
		);
		const f = fixture({
			trails: createTrailsMigrations({ execute, contractState: unfinished }),
		});
		f.h.build.add("f1", { labels: { [MIGRATION_LABEL]: "orders-v2" } });
		accepted(await f.promote(first));
		const service = f.h.withStore(second);
		await service.tick(f.h.ctx());
		const before = first.getStreamHead?.(`cd-execution-${DEV}`);

		for (let i = 0; i < 5; i += 1) {
			f.h.clock.advance(1_000);
			await service.tick(f.h.ctx());
		}
		expect(first.getStreamHead?.(`cd-execution-${DEV}`)).toEqual(before);

		held = false;
		f.h.clock.advance(CD_DEFAULTS.leaseRenewMs);
		await service.tick(f.h.ctx());
		await service.tick(f.h.ctx());
		expect(execute.mock.calls.at(-1)?.[0].phase).toBe("contract");
		const [record] = await service.list();
		expect(record?.state).toBe(PromotionState.PROMOTED);
	},
);

it.each([
	{ stage: "open", denied: false },
	{ stage: "apply", denied: false },
	{ stage: "apply", denied: true },
] as const)(
	"tears down an expired preview after a rollback on it stopped at $stage (denied: $denied)",
	async ({ stage, denied }) => {
		const f = fixture();
		const { h } = f;
		const ttlMs = CD_DEFAULTS.leaseTtlMs;
		h.build.add("f2");
		const previews = h.withStore(first);
		const preview = accepted(
			await previews.createPreview(
				{ buildId: fid("f1"), sourceCampId: DEV, ttlMs, idempotencyKey: "pv" },
				h.ctx(),
			),
		);
		const target = camp(preview.campId);
		h.desired.seed(target, "f2", resolvedFor(target, "alpha", "f2"));
		const rollback = (key: string) =>
			h
				.withStore(first)
				.rollback(
					{ campId: target, reason: "restore", idempotencyKey: key },
					h.ctx(),
				);
		await interruptAfter(f, stage, () => rollback("stopped"));
		if (denied) h.gate.denyCamps.add(target);

		const expired = await h.withStore(second).expirePreviews(h.ctx());

		expect(expired).toHaveLength(denied ? 0 : 1);
		if (denied) expectConflict(await rollback("unreviewed"));
		else
			expect((await h.desired.current(target))?.origin).toBe(
				SetOrigin.TEARDOWN,
			);
	},
);

it.each(["current", "equal"] as const)(
	"admits later work after a rollback to the %s Set stopped",
	async (named) => {
		const f = fixture();
		const base = await f.h.desired.current(DEV);
		accepted(await f.promote(first));
		accepted(await f.rollback(first, "landed"));
		const restored = await f.h.desired.current(DEV);
		const target = named === "current" ? restored : base;
		const apply = vi.spyOn(f.h.desired, "apply");
		if (named === "equal") apply.mockRejectedValueOnce(new Error("offline"));
		const confirm = f.rollback(first, "confirm", target?.setId as SetId);
		if (named === "equal") await expect(confirm).rejects.toThrow("offline");
		else {
			accepted(await confirm);
			expect(apply).not.toHaveBeenCalled();
			expect((await f.h.desired.current(DEV))?.setId).toBe(restored?.setId);
		}

		accepted(await f.rollback(second, "again", base?.setId as SetId));
		expect((await promoteNext(f)).state).toBe(PromotionState.PROMOTED);
	},
);

it("changes no Set when the Rail under a reviewed rollback cannot be restored", async () => {
	const f = fixture();
	const { h } = f;
	const base = await h.desired.current(DEV);
	accepted(await f.promote(first));
	await interruptAfter(f, "bind", () => promoteRail(f, first));
	vi.spyOn(h.campPolicy, "restore").mockResolvedValueOnce({
		ok: false,
		reasons: [],
	});

	const refused = await f.rollback(second, "one", base?.setId as SetId);
	expect(refused.ok).toBe(false);
	expect((await h.desired.current(DEV))?.buildId).toBe("f1");

	accepted(await f.rollback(second, "two", base?.setId as SetId));
	expect((await h.campPolicy.binding(DEV))?.buildId).toBe("");
	expect((await h.desired.current(DEV))?.buildId).toBe("f0");
});

it("ends a promotion whose migration is refused, and promotes again with a new key once corrected", async () => {
	let denied = true;
	const execute = vi.fn(async (): Promise<DataMigrationRun> => {
		if (denied)
			throw Object.assign(new Error("permission denied"), { code: "42501" });
		return { status: "completed", dualWindowOpen: false, blockedReasons: [] };
	});
	const f = fixture({
		trails: createTrailsMigrations({ execute, contractState: unfinished }),
	});
	f.h.build.add("f1", { labels: { [MIGRATION_LABEL]: "orders-v2" } });
	const { promotionId } = accepted(await f.promote(first));
	const service = f.h.withStore(second);
	await service.tick(f.h.ctx());

	const refused = await service.get(pid(promotionId));
	expect(refused?.state).toBe(PromotionState.REJECTED);
	expect(refused?.reasons.map(({ code }) => code)).toContain(
		TRAILS_REASON.refused,
	);
	expect(refused?.reasons[0]?.remediation).toContain("new idempotency key");
	expect(execute).toHaveBeenCalledTimes(1);

	denied = false;
	expect(accepted(await f.promote(second))).toMatchObject({
		promotionId,
		state: PromotionState.REJECTED,
	});
	accepted(
		await service.promote(
			{ buildId: fid("f1"), targets: [DEV], idempotencyKey: "corrected" },
			f.h.ctx(),
		),
	);
	await service.tick(f.h.ctx());
	await service.tick(f.h.ctx());
	expect((await f.h.desired.current(DEV))?.buildId).toBe("f1");
});

it("supersedes a promotion whose migration keeps failing when another build is promoted", async () => {
	const execute = vi.fn(async (): Promise<DataMigrationRun> => {
		throw new Error("connection terminated");
	});
	const f = fixture({
		trails: createTrailsMigrations({ execute, contractState: unfinished }),
	});
	f.h.build.add("f1", { labels: { [MIGRATION_LABEL]: "orders-v2" } });
	const { promotionId } = accepted(await f.promote(first));
	const service = f.h.withStore(second);
	await service.tick(f.h.ctx());
	expect((await service.get(pid(promotionId)))?.state).toBe(
		PromotionState.APPLYING,
	);

	expect((await promoteNext(f)).state).toBe(PromotionState.PROMOTED);
	expect((await service.get(pid(promotionId)))?.state).toBe(
		PromotionState.SUPERSEDED,
	);
});

it("asks Trails again at once when a caller ticks one promotion", async () => {
	let held = true;
	const execute = vi.fn(
		async (): Promise<DataMigrationRun> => ({
			status: held ? "held" : "completed",
			dualWindowOpen: false,
			blockedReasons: [],
		}),
	);
	const f = fixture({
		trails: createTrailsMigrations({ execute, contractState: unfinished }),
	});
	f.h.build.add("f1", { labels: { [MIGRATION_LABEL]: "orders-v2" } });
	const { promotionId } = accepted(await f.promote(first));
	const service = f.h.withStore(second);
	await service.tick(f.h.ctx());
	held = false;

	await service.tick(f.h.ctx());
	expect((await service.get(pid(promotionId)))?.state).not.toBe(
		PromotionState.PROMOTED,
	);
	await service.tick(f.h.ctx(), { promotionId: pid(promotionId) });

	expect((await service.get(pid(promotionId)))?.state).toBe(
		PromotionState.PROMOTED,
	);
});

it("keeps a bound Rail when a rollback names no Set to restore", async () => {
	const f = fixture();
	accepted(await promoteRail(f, first));

	const refused = await f.rollback(first, "none", "" as SetId);

	expectConflict(refused, PROMOTION_REASON.rollbackNoPredecessor);
	expect((await f.h.campPolicy.binding(DEV))?.buildId).toBe("r1");
});
