import { EVENTSTORE_LIMITS } from "@hobo/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorkflowEngine, defineWorkflow } from "../../src/workflow.js";
import {
	createEventStoreRunIndex,
	createWorkflowSweeper,
	type WorkflowSweepEvent,
	type WorkflowSweeperOptions,
} from "../../src/workflow-sweep.js";
import {
	createSharedJournal,
	manualClock,
	type SharedJournal,
	stopHostAt,
} from "../support/shared-journal.js";

const leaseMs = 3_000;
let shared: SharedJournal;

beforeEach(() => {
	shared = createSharedJournal();
});

afterEach(() => {
	vi.useRealTimers();
	shared.remove();
});

function greeting(effects: string[] = []) {
	return defineWorkflow({
		name: "greeting",
		run: (ctx, args: string) =>
			ctx.step("greet", () => {
				effects.push(args);
				return `hello ${args}`;
			}),
	});
}

function sweeperOn(
	clock: ReturnType<typeof manualClock>,
	definitions: WorkflowSweeperOptions["definitions"],
	wakesPerSweep = 100,
) {
	const store = shared.connect();
	const engine = createWorkflowEngine({ store, clock, leaseMs });
	const events: WorkflowSweepEvent[] = [];
	const sweeper = createWorkflowSweeper({
		engine,
		runs: createEventStoreRunIndex(store, { tenant: shared.tenant }),
		definitions,
		wakesPerSweep,
		onEvent: (event) => events.push(event),
	});
	return { engine, events, sweeper };
}

async function stopRun(
	type: string,
	runId: string,
	clock: ReturnType<typeof manualClock>,
	definition = greeting(),
) {
	const engine = createWorkflowEngine({
		store: stopHostAt(shared.connect(), type),
		clock,
		leaseMs,
	});
	await expect(engine.start(definition, runId, { runId })).rejects.toThrow(
		"host stopped",
	);
}

it("wakes runs another host left stopped, once their claims lapse", async () => {
	const clock = manualClock();
	const runIds = ["one", "two", "three", "four", "five"];
	for (const runId of runIds) await stopRun("run.StepScheduled", runId, clock);
	const effects: string[] = [];
	const { engine, events, sweeper } = sweeperOn(clock, [greeting(effects)]);
	await sweeper.sweep();
	expect(events).toEqual([]);
	clock.advance(leaseMs);
	await sweeper.sweep();
	expect(events).toEqual(runIds.map((runId) => ({ kind: "woken", runId })));
	await vi.waitFor(async () => {
		for (const runId of runIds)
			expect((await engine.inspect(runId)).state).toBe("completed");
	});
	await sweeper.sweep();
	expect(events).toHaveLength(runIds.length);
	expect(effects.sort()).toEqual([...runIds].sort());
});

it("lists every unfinished run past one journal page", async () => {
	const store = shared.connect();
	const runIds = Array.from(
		{ length: EVENTSTORE_LIMITS.maxReadPage + 1 },
		(_, index) => `run-${index}`,
	);
	for (const runId of runIds)
		await store.append(
			{
				id: runId,
				streamId: `run/${runId}`,
				seq: 1,
				type: "run.Started",
				data: {},
			},
			0,
		);
	const index = createEventStoreRunIndex(store, { tenant: shared.tenant });
	expect(await index.unfinished()).toEqual(runIds);
});

it("wakes a sleeping run only after its deadline", async () => {
	const clock = manualClock();
	const nap = defineWorkflow({
		name: "nap",
		async run(ctx) {
			await ctx.sleep(10_000);
			return "rested";
		},
	});
	const stopped = createWorkflowEngine({
		store: shared.connect(),
		clock,
		leaseMs,
		wait: async () => {
			throw new Error("host stopped");
		},
	});
	await expect(stopped.start(nap, null, { runId: "nap" })).rejects.toThrow(
		"host stopped",
	);
	const { engine, events, sweeper } = sweeperOn(clock, [nap]);
	clock.advance(9_999);
	await sweeper.sweep();
	expect(events).toEqual([]);
	expect(await engine.inspect("nap")).toMatchObject({
		state: "sleeping",
		wakeAtMs: 11_000,
	});
	clock.advance(1);
	await sweeper.sweep();
	await vi.waitFor(async () =>
		expect((await engine.inspect("nap")).state).toBe("completed"),
	);
});

it("reports doubtful and unregistered runs once and does not run them", async () => {
	const clock = manualClock();
	await stopRun("run.StepCompleted", "doubtful", clock);
	await stopRun(
		"run.StepScheduled",
		"unknown",
		clock,
		defineWorkflow({
			name: "retired",
			run: (ctx, _args: string) => ctx.step("work", () => "done"),
		}),
	);
	clock.advance(leaseMs);
	const effects: string[] = [];
	const { engine, events, sweeper } = sweeperOn(clock, [greeting(effects)]);
	await sweeper.sweep();
	await sweeper.sweep();
	expect(events).toEqual([
		{
			kind: "in-doubt",
			runId: "doubtful",
			steps: [{ index: 0, name: "greet" }],
		},
		{ kind: "unregistered", runId: "unknown", workflowName: "retired" },
	]);
	expect(effects).toEqual([]);
	await engine.settle("doubtful", 0, { kind: "not-applied" });
	await sweeper.sweep();
	await vi.waitFor(() => expect(effects).toEqual(["doubtful"]));
});

it("keeps sweeping past a damaged journal and a run that keeps failing", async () => {
	const clock = manualClock();
	const store = shared.connect();
	await store.append(
		{ id: "x", streamId: "run/damaged", seq: 1, type: "run.Started", data: 1 },
		0,
	);
	await stopRun("run.StepScheduled", "changed", clock);
	await stopRun("run.StepScheduled", "healthy", clock);
	clock.advance(leaseMs);
	const { engine, events, sweeper } = sweeperOn(
		clock,
		[
			defineWorkflow({
				name: "greeting",
				async run(ctx, args: string) {
					if (args === "changed") throw new Error("host bug");
					return ctx.step("greet", () => args);
				},
			}),
		],
		1,
	);
	await sweeper.sweep();
	await vi.waitFor(() =>
		expect(events).toContainEqual({
			kind: "failed",
			runId: "changed",
			error: new Error("host bug"),
		}),
	);
	expect(events).toContainEqual({
		kind: "failed",
		runId: "damaged",
		error: expect.any(Error),
	});
	await sweeper.sweep();
	await vi.waitFor(async () =>
		expect((await engine.inspect("healthy")).state).toBe("completed"),
	);
});

it("lets two sweeping hosts wake one run without repeating its effect", async () => {
	const clock = manualClock();
	await stopRun("run.StepScheduled", "raced", clock);
	clock.advance(leaseMs);
	const effects: string[] = [];
	const left = sweeperOn(clock, [greeting(effects)]);
	const right = sweeperOn(clock, [greeting(effects)]);
	await Promise.all([left.sweeper.sweep(), right.sweeper.sweep()]);
	await vi.waitFor(async () =>
		expect((await left.engine.inspect("raced")).state).toBe("completed"),
	);
	await new Promise((resolve) => setImmediate(resolve));
	expect(effects).toEqual(["raced"]);
	expect(
		[...left.events, ...right.events].filter(({ kind }) => kind === "failed"),
	).toEqual([]);
});

it("sweeps on an interval until stopped", async () => {
	vi.useFakeTimers();
	const unfinished = vi.fn(async () => []);
	const sweeper = createWorkflowSweeper({
		engine: createWorkflowEngine(),
		runs: { unfinished, finish: () => undefined },
		definitions: [],
		onEvent: () => undefined,
	});
	const stop = sweeper.start(1_000);
	await vi.advanceTimersByTimeAsync(2_000);
	expect(unfinished).toHaveBeenCalledTimes(3);
	await stop();
	await vi.advanceTimersByTimeAsync(5_000);
	expect(unfinished).toHaveBeenCalledTimes(3);
	expect(() => sweeper.start(0)).toThrow(TypeError);
});

it("leaves a run its own engine is executing alone", async () => {
	const clock = manualClock();
	const { engine, events, sweeper } = sweeperOn(clock, []);
	let finish!: () => void;
	const wf = defineWorkflow({
		name: "busy",
		run: () =>
			new Promise<string>((resolve) => {
				finish = () => resolve("done");
			}),
	});
	const running = engine.start(wf, null, { runId: "busy" });
	await vi.waitFor(() => expect(finish).toBeDefined());
	clock.advance(leaseMs);
	await sweeper.sweep();
	expect(events).toEqual([]);
	finish();
	expect((await running).result).toBe("done");
});

it("reports a run again when another of its steps falls in doubt", async () => {
	const clock = manualClock();
	const pair = defineWorkflow({
		name: "pair",
		async run(ctx, _args: string) {
			await ctx.step("first", () => 1);
			return ctx.step("second", () => 2);
		},
	});
	await stopRun("run.StepCompleted", "pair", clock, pair);
	clock.advance(leaseMs);
	const { engine, events, sweeper } = sweeperOn(clock, [pair]);
	await sweeper.sweep();
	await engine.settle("pair", 0, { kind: "completed", result: 1 });
	const second = createWorkflowEngine({
		store: stopHostAt(shared.connect(), "run.StepCompleted"),
		clock,
		leaseMs,
	});
	await expect(second.resume(pair, "pair", "pair")).rejects.toThrow(
		"host stopped",
	);
	clock.advance(leaseMs);
	await sweeper.sweep();
	expect(events).toMatchObject([
		{ kind: "in-doubt", steps: [{ index: 0 }] },
		{ kind: "in-doubt", steps: [{ index: 1 }] },
	]);
});

it("wakes a run even when the observer throws", async () => {
	const clock = manualClock();
	await stopRun("run.StepScheduled", "observed", clock);
	clock.advance(leaseMs);
	const warning = vi
		.spyOn(process, "emitWarning")
		.mockImplementation(() => undefined);
	const store = shared.connect();
	const engine = createWorkflowEngine({ store, clock, leaseMs });
	const sweeper = createWorkflowSweeper({
		engine,
		runs: createEventStoreRunIndex(store, { tenant: shared.tenant }),
		definitions: [greeting()],
		onEvent: () => {
			throw new Error("log sink closed");
		},
	});
	await sweeper.sweep();
	await vi.waitFor(async () =>
		expect((await engine.inspect("observed")).state).toBe("completed"),
	);
	expect(warning).toHaveBeenCalledTimes(1);
	warning.mockRestore();
});
