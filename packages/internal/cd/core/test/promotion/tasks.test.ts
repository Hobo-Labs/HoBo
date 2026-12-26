import { create } from "@bufbuild/protobuf";
import type { AppendOptions, EventInput } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	HookKind,
	HookPoint,
	type HookRecordSchema,
	PromotionState,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	TaskDefinitionRecordSchema,
	TaskInputType,
	TaskStepState,
} from "../../src/_generated/cd_pb.js";
import { CD_DEFAULTS, CD_STREAMS } from "../../src/events.js";
import {
	type ActionRequest,
	ActionUnansweredError,
	type PromoteRequest,
} from "../../src/ports.js";
import {
	foldPromotion,
	PROMOTION_REASON,
	TASK_REASON,
} from "../../src/promotion/index.js";
import { ACTION_UNANSWERED, reason } from "../../src/promotion/reasons.js";
import { pipelineNode } from "./doubles.js";
import { harness } from "./harness.js";
import { camp, fid, MemoryEventStore, MINUTE, pid } from "./store.js";

type Hook = Exclude<
	Parameters<typeof create<typeof HookRecordSchema>>[1],
	undefined
>;
const text = (value: string) => ({ value: { case: "text" as const, value } });
const MIGRATE = create(TaskDefinitionRecordSchema, {
	name: "migrate",
	kind: HookKind.ACTION,
	ref: "schema.expand",
	inputs: [
		{ name: "table", type: TaskInputType.TEXT },
		{
			name: "batch",
			type: TaskInputType.INTEGER,
			defaultValue: { value: { case: "integer", value: 500n } },
		},
	],
	maxAttempts: 3,
	retryDelayMs: 5_000n,
	waitDeadlineMs: BigInt(MINUTE),
	compensation: "revert",
});
const REVERT = create(TaskDefinitionRecordSchema, {
	name: "revert",
	kind: HookKind.ACTION,
	ref: "schema.revert",
	inputs: [{ name: "table", type: TaskInputType.TEXT }],
	maxAttempts: 2,
	waitDeadlineMs: BigInt(MINUTE),
});
const CHECK = create(TaskDefinitionRecordSchema, {
	name: "check",
	kind: HookKind.ACTION,
	ref: "health.check",
	waitDeadlineMs: BigInt(MINUTE),
});
const migrate = {
	point: HookPoint.BEFORE_APPLY,
	task: "migrate",
	inputs: [{ name: "table", value: text("orders") }],
};
const check = { point: HookPoint.AFTER_CONVERGED, task: "check" };
const failed = { ok: false as const, reasons: [] };
const done = { ok: true as const, value: { status: "succeeded" as const } };
const running = { ok: true as const, value: { status: "running" as const } };

class StoppableStore extends MemoryEventStore {
	appendsLeft = Number.POSITIVE_INFINITY;
	override async append(
		streamId: string,
		events: EventInput[],
		opts: AppendOptions,
	) {
		if (this.appendsLeft <= 0) throw new Error("host stopped");
		this.appendsLeft -= 1;
		return super.append(streamId, events, opts);
	}
}

function world(hooks: readonly Hook[] = [migrate, check], camps = ["dev-1"]) {
	const h = harness();
	const journal = new StoppableStore(h.clock.now);
	for (const action of ["schema.expand", "schema.revert", "health.check"])
		h.actions.supported.add(action);
	h.pipelines.define(
		"shop",
		[pipelineNode("dev", { campIds: camps, hooks: [...hooks] })],
		undefined,
		[MIGRATE, REVERT, CHECK],
	);
	let service = h.withStore(journal);
	let promotionId = "";
	const release = async (
		build: string,
		options: Pick<PromoteRequest, "driverOnly"> = {},
	) => {
		h.build.add(build);
		h.pipelines.makeAvailable("shop", "dev", build);
		const out = await service.promote(
			{
				buildId: fid(build),
				targets: camps.map(camp),
				...options,
				idempotencyKey: build,
				pipeline: "shop",
				node: "dev",
			},
			h.ctx(),
		);
		if (out.ok) promotionId = out.value.promotionId;
		return out;
	};
	const converge = async () => {
		for (const campId of camps) {
			const set = await h.desired.current(camp(campId));
			h.desired.observed.set(
				campId,
				create(ReconcileObservationRecordSchema, {
					campId,
					setId: set?.setId ?? "",
					status: ReconcileStatus.CONVERGED,
				}),
			);
		}
	};
	return {
		...h,
		journal,
		release,
		converge,
		restart: () => {
			service = h.withStore(journal);
		},
		tick: async (advanceMs = 0) => {
			h.clock.advance(advanceMs);
			await converge();
			await service.tick(h.ctx());
		},
		abort: (id = promotionId) =>
			service.abort?.({ promotionId: pid(id), reason: "bad release" }, h.ctx()),
		state: async (id = promotionId) => (await service.get(pid(id)))?.state,
		reasons: async () =>
			(await service.get(pid(promotionId)))?.reasons.map(({ code }) => code) ??
			[],
		steps: () => [
			...(foldPromotion(
				promotionId,
				journal.stream(CD_STREAMS.promotion(promotionId)),
			)
				?.camps.get("dev-1")
				?.tasks.values() ?? []),
		],
		called: () => h.actions.requests.map(({ action }) => action),
	};
}

function executor() {
	const outcomes = new Map<string, boolean>();
	const effects: string[] = [];
	const failing = new Set<string>();
	return {
		effects,
		failing,
		execute: ({ action, idempotencyKey, attempt }: ActionRequest) => {
			const known = outcomes.get(idempotencyKey);
			if (known === true) return done;
			const operation = `${idempotencyKey}#${attempt}`;
			if (outcomes.has(operation)) return failed;
			if (failing.has(action)) {
				outcomes.set(operation, false);
				return failed;
			}
			outcomes.set(idempotencyKey, true);
			effects.push(action);
			return done;
		},
	};
}

describe("promotion tasks", () => {
	it("passes declared inputs and defaults, then promotes", async () => {
		const w = world();
		expect(await w.release("f1")).toMatchObject({
			ok: true,
			value: { state: PromotionState.PROMOTED },
		});
		expect(w.called()).toEqual(["schema.expand", "health.check"]);
		expect(w.actions.requests[0]).toMatchObject({
			attempt: 1,
			inputs: [
				{ name: "table", value: { value: { case: "text", value: "orders" } } },
				{ name: "batch", value: { value: { case: "integer", value: 500n } } },
			],
			subject: { campId: "dev-1", pipeline: "shop", node: "dev" },
		});
	});

	it("refuses a promotion whose action no executor supports", async () => {
		const w = world();
		w.actions.supported.delete("schema.revert");
		expect(await w.release("f1")).toMatchObject({
			ok: false,
			reasons: [{ code: PROMOTION_REASON.actionUnsupported }],
		});
		expect(w.actions.requests).toEqual([]);
	});

	it("keeps the retry limit, delay and key across restarts", async () => {
		const w = world();
		w.actions.respond = () => failed;
		await w.release("f1");
		w.restart();
		await w.tick(4_999);
		expect(w.actions.requests).toHaveLength(1);
		await w.tick(1);
		w.restart();
		await w.tick(5_000);
		expect(w.actions.requests.map(({ attempt }) => attempt)).toEqual([1, 2, 3]);
		expect(
			new Set(w.actions.requests.map((item) => item.idempotencyKey)).size,
		).toBe(1);
		expect(await w.state()).toBe(PromotionState.REJECTED);
		expect(await w.reasons()).toContain(TASK_REASON.failed);
		await w.tick(MINUTE);
		expect(w.actions.requests).toHaveLength(3);
	});

	it("asks once more at the recorded deadline, then undoes an unknown outcome", async () => {
		const w = world();
		w.actions.respond = ({ action }) => {
			if (action === "schema.expand")
				throw new ActionUnansweredError(
					reason(
						ACTION_UNANSWERED.unreachable,
						"The executor did not answer.",
						"Check that the executor runs.",
						action,
					),
				);
			return done;
		};
		await w.release("f1");
		const [step] = w.steps();
		w.restart();
		await w.tick(MINUTE / 2);
		expect(w.steps()[0]?.deadlineAt).toBe(step?.deadlineAt);
		const before = w.called().length;
		w.restart();
		await w.tick(MINUTE / 2);
		expect(w.called().slice(before)).toEqual([
			"schema.expand",
			"schema.revert",
		]);
		expect(w.steps().map(({ state }) => state)).toEqual([
			TaskStepState.UNKNOWN,
			TaskStepState.SUCCEEDED,
		]);
		expect(await w.reasons()).toEqual(
			expect.arrayContaining([
				TASK_REASON.outcomeUnknown,
				ACTION_UNANSWERED.unreachable,
			]),
		);
	});

	it("accepts a result the executor recorded while the host was stopped past the deadline", async () => {
		const w = world([migrate]);
		w.actions.respond = () => running;
		await w.release("f1");
		w.actions.respond = () => done;
		w.restart();
		await w.tick(2 * MINUTE);
		expect(await w.state()).toBe(PromotionState.PROMOTED);
	});

	it("starts no further task in a promotion that a newer build replaces", async () => {
		const w = world([migrate, { ...check, point: HookPoint.BEFORE_APPLY }]);
		w.actions.respond = () => running;
		await w.release("f1");
		const older = w.actions.requests[0]?.subject.promotionId;
		await w.release("f2");
		w.actions.respond = () => done;
		await w.tick(MINUTE / 2);
		await w.tick(MINUTE / 2);
		expect(
			w.actions.requests
				.filter(({ subject }) => subject.promotionId === older)
				.map(({ action }) => action),
		).toEqual(["schema.expand", "schema.expand"]);
		expect(await w.state()).toBe(PromotionState.PROMOTED);
	});

	it("keeps a failed promotion open until a running task without an undo settles", async () => {
		const w = world([{ ...check, point: HookPoint.BEFORE_APPLY }]);
		w.actions.respond = () => running;
		await w.release("f1");
		w.build.unusable.add("f1");
		await w.tick(1_000);
		expect(await w.state()).toBe(PromotionState.RESOLVING);
		w.actions.respond = () => done;
		await w.tick(MINUTE / 2);
		expect(w.steps()[0]?.state).toBe(TaskStepState.SUCCEEDED);
		expect(await w.state()).toBe(PromotionState.REJECTED);
	});

	it("restores the release and withholds the undo when a task step is unreadable", async () => {
		const w = world();
		await w.release("f1");
		w.actions.respond = ({ action }) =>
			action === "health.check" ? running : done;
		await w.release("f2");
		const recorded = w.journal.all.findLast(
			({ event }) => event.meta?.taskStep !== undefined,
		);
		if (!recorded?.event.meta) throw new Error("no task step was recorded");
		recorded.event.meta.taskStep = { state: "from-a-later-version" };
		w.build.unusable.add("f2");
		await w.tick(MINUTE);
		expect((await w.desired.current(camp("dev-1")))?.buildId).toBe("f1");
		expect(await w.reasons()).toContain(TASK_REASON.compensationWithheld);
		expect(w.called()).not.toContain("schema.revert");
	});

	it("holds a promoted Camp for the undo that a failed sibling Camp causes", async () => {
		const w = world([migrate, check], ["dev-1", "dev-2"]);
		await w.release("f1");
		await w.converge();
		w.actions.respond = ({ action, subject }) =>
			action === "health.check" && subject.campId === "dev-2" ? failed : done;
		const before = w.actions.requests.length;
		await w.release("f2");
		await w.release("f3");
		const later = w.actions.requests
			.slice(before)
			.filter(({ subject }) => subject.campId === "dev-1");
		expect(later.map(({ action }) => action)).toEqual([
			"schema.expand",
			"health.check",
		]);
		for (let turn = 0; turn < 3; turn += 1) await w.tick(1_000);
		expect(
			w.actions.requests
				.slice(before)
				.filter(({ subject }) => subject.campId === "dev-1")
				.map(({ action, subject }) => `${subject.buildId} ${action}`)
				.slice(0, 4),
		).toEqual([
			"f2 schema.expand",
			"f2 health.check",
			"f2 schema.revert",
			"f3 schema.expand",
		]);
	});

	it("undoes a failed driver-only promotion on the ordinary tick", async () => {
		const w = world();
		await w.release("f1");
		await w.converge();
		w.actions.respond = ({ action }) =>
			action === "health.check" ? failed : done;
		const started = await w.release("f2", { driverOnly: true });
		if (!started.ok) throw new Error("the driver-only promotion was refused");
		await w.withStore(w.journal).tick(w.ctx(), {
			promotionId: pid(started.value.promotionId),
			allowDriverOnly: true,
		});
		expect(w.called()).not.toContain("schema.revert");
		await w.tick(1_000);
		expect(w.called().at(-1)).toBe("schema.revert");
		expect(await w.state()).toBe(PromotionState.FAILED);
	});

	it("spaces polls of a running action without writing to the journal", async () => {
		const w = world();
		w.actions.respond = () => running;
		await w.release("f1");
		const written = w.journal.all.length;
		await w.tick(500);
		expect(w.journal.all).toHaveLength(written);
		expect(w.actions.requests).toHaveLength(1);
		w.actions.respond = () => done;
		await w.tick(500);
		expect(await w.state()).toBe(PromotionState.PROMOTED);
	});

	it("runs a hook's finished task once when another hook is inserted", async () => {
		const w = world();
		w.actions.respond = ({ action }) =>
			action === "health.check" ? running : done;
		await w.release("f1");
		w.pipelines.define(
			"shop",
			[
				pipelineNode("dev", {
					campIds: ["dev-1"],
					hooks: [{ ...check, point: HookPoint.BEFORE_APPLY }, migrate, check],
				}),
			],
			undefined,
			[MIGRATE, REVERT, CHECK],
		);
		w.actions.respond = () => done;
		await w.tick(MINUTE / 2);
		expect(w.called().filter((action) => action === "schema.expand")).toEqual([
			"schema.expand",
		]);
	});

	it("holds the Camp for an open task, then lets the newer build proceed", async () => {
		const w = world([migrate]);
		w.actions.respond = () => running;
		await w.release("f1");
		const older = w.actions.requests[0]?.subject.promotionId ?? "";
		await w.release("f2");
		expect(await w.state(older)).toBe(PromotionState.RESOLVING);
		expect(w.actions.requests).toHaveLength(1);
		w.actions.respond = () => done;
		await w.tick(MINUTE / 2);
		await w.tick(MINUTE / 2);
		expect(await w.state(older)).toBe(PromotionState.SUPERSEDED);
		expect(await w.state()).toBe(PromotionState.PROMOTED);
	});

	it("restores the release, waits for it to converge, then undoes the migration once", async () => {
		const w = world();
		await w.release("f1");
		await w.converge();
		const ran = w.called().length;
		w.actions.respond = ({ action }) =>
			action === "health.check" ? failed : done;
		await w.release("f2");
		expect((await w.desired.current(camp("dev-1")))?.buildId).toBe("f1");
		expect(w.called().slice(ran)).toEqual(["schema.expand", "health.check"]);
		expect(await w.state()).not.toBe(PromotionState.FAILED);
		for (let turn = 0; turn < 3; turn += 1) {
			w.restart();
			await w.tick(1_000);
		}
		expect(w.called().slice(ran + 2)).toEqual(["schema.revert"]);
		expect(w.actions.requests.at(-1)).toMatchObject({
			inputs: [{ name: "table" }],
			compensates: w.actions.requests[ran]?.idempotencyKey,
		});
		expect(await w.state()).toBe(PromotionState.FAILED);
	});

	it("lets a running migration settle after an abort, then undoes it once", async () => {
		const w = world();
		const e = executor();
		let answer: typeof running | undefined = running;
		w.actions.respond = (request) => answer ?? e.execute(request);
		await w.release("f1");
		await w.abort();
		expect(await w.state()).not.toBe(PromotionState.FAILED);
		answer = undefined;
		w.restart();
		for (let i = 0; i < 4; i += 1) await w.tick(MINUTE);
		expect(await w.state()).toBe(PromotionState.FAILED);
		expect(e.effects).toEqual(["schema.expand", "schema.revert"]);
		expect(await w.reasons()).toContain(PROMOTION_REASON.aborted);
	});

	it("starts no further hook once the promotion is aborted", async () => {
		const w = world([{ ...check, point: HookPoint.BEFORE_APPLY }, migrate]);
		const e = executor();
		w.actions.respond = async (request) => {
			if (request.action === "health.check")
				await w.abort(request.subject.promotionId);
			return e.execute(request);
		};
		await w.release("f0");
		for (let i = 0; i < 3; i += 1) await w.tick(MINUTE);
		expect(e.effects).toEqual(["health.check"]);
		expect(await w.state()).toBe(PromotionState.FAILED);
	});

	it("withholds the undo when the failed release is still the current one", async () => {
		const w = world();
		w.actions.respond = ({ action }) =>
			action === "health.check" ? failed : done;
		await w.release("f1");
		await w.tick(1_000);
		expect(w.called()).toEqual(["schema.expand", "health.check"]);
		expect(await w.reasons()).toContain(TASK_REASON.compensationWithheld);
	});

	it("withholds the undo when the restored release never converges", async () => {
		const w = world();
		await w.release("f1");
		w.actions.respond = ({ action }) =>
			action === "health.check" ? failed : done;
		await w.release("f2");
		w.desired.status = async () => undefined;
		await w.tick(CD_DEFAULTS.verificationProgressDeadlineMs);
		expect(w.called()).not.toContain("schema.revert");
		expect(await w.reasons()).toContain(TASK_REASON.compensationWithheld);
	});

	it("reports a compensation that keeps failing after its last attempt", async () => {
		const w = world();
		await w.release("f1");
		w.actions.respond = ({ action }) =>
			action === "schema.expand" ? done : failed;
		await w.release("f2");
		await w.tick(1_000);
		await w.tick(1_000);
		expect(w.called().filter((item) => item === "schema.revert")).toHaveLength(
			2,
		);
		expect(await w.reasons()).toContain(TASK_REASON.compensationFailed);
		expect(await w.state()).toBe(PromotionState.FAILED);
	});

	it.each([
		["succeeds", [], ["schema.expand", "health.check"]],
		["fails its check", ["health.check"], ["schema.expand", "schema.revert"]],
	] as const)(
		"applies each effect once wherever the host stops when a release %s",
		async (_, failing, expected) => {
			let stops = 0;
			for (let appends = 0; ; appends += 1) {
				const w = world();
				const remote = executor();
				w.actions.respond = remote.execute;
				await w.release("f1");
				await w.converge();
				remote.effects.length = 0;
				for (const action of failing) remote.failing.add(action);
				w.journal.appendsLeft = appends;
				const first = await w.release("f2").catch(() => undefined);
				for (let turn = 0; turn < 3 && w.journal.appendsLeft > 0; turn += 1)
					await w.tick(1_000);
				const stopped = w.journal.appendsLeft <= 0;
				w.journal.appendsLeft = Number.POSITIVE_INFINITY;
				w.restart();
				if (!first?.ok) await w.release("f2");
				for (let turn = 0; turn < 6; turn += 1) {
					w.restart();
					await w.tick(CD_DEFAULTS.leaseTtlMs / 4);
				}
				expect(remote.effects, `stopped after ${appends} appends`).toEqual(
					expected,
				);
				expect(await w.state()).toBe(
					failing.length > 0 ? PromotionState.FAILED : PromotionState.PROMOTED,
				);
				if (!stopped) break;
				stops += 1;
			}
			expect(stops).toBeGreaterThan(10);
		},
	);
});
