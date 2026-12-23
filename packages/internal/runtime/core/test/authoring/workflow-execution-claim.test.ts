import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorkflowEngine, defineWorkflow } from "../../src/workflow.js";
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

function host(clock = manualClock()) {
	return createWorkflowEngine({ store: shared.connect(), clock, leaseMs });
}

function gate() {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { open, opened };
}

function chargeWorkflow(options: { idempotencyKey?: string } = {}) {
	const charges: string[] = [];
	const wf = defineWorkflow({
		name: "charge",
		run: (ctx) =>
			ctx.step(
				"charge",
				() => {
					charges.push(options.idempotencyKey ?? "unkeyed");
					return "charged";
				},
				options,
			),
	});
	return { charges, wf };
}

async function stopAfterCharge(options: { idempotencyKey?: string } = {}) {
	const clock = manualClock();
	const { charges, wf } = chargeWorkflow(options);
	const stopped = createWorkflowEngine({
		store: stopHostAt(shared.connect(), "run.StepCompleted"),
		clock,
		leaseMs,
	});
	await expect(stopped.start(wf, null, { runId: "charge" })).rejects.toThrow(
		"host stopped",
	);
	expect(charges).toHaveLength(1);
	clock.advance(leaseMs);
	return { charges, wf, engine: host(clock) };
}

it("runs an effect once when two hosts resume the same run", async () => {
	const clock = manualClock();
	const entered = gate();
	const finish = gate();
	let effects = 0;
	let stopped = true;
	const wf = defineWorkflow({
		name: "two-hosts",
		async run(ctx) {
			if (stopped) throw new Error("host stopped");
			return ctx.step("effect", async () => {
				effects += 1;
				entered.open();
				await finish.opened;
				return effects;
			});
		},
	});
	const first = host(clock);
	const second = host(clock);
	await expect(first.start(wf, null, { runId: "shared" })).rejects.toThrow(
		"host stopped",
	);
	stopped = false;
	const running = first.resume(wf, "shared", null);
	await entered.opened;
	const competing = second.resume(wf, "shared", null).catch((error) => error);
	await new Promise((resolve) => setImmediate(resolve));
	finish.open();
	expect(await competing).toMatchObject({
		code: "workflow.claimed",
		leaseUntilMs: clock.nowMs() + leaseMs,
	});
	expect((await running).result).toBe(1);
	expect(effects).toBe(1);
});

it("admits another host only once the claim has lapsed", async () => {
	const clock = manualClock();
	const { charges, wf } = chargeWorkflow();
	const stopped = createWorkflowEngine({
		store: stopHostAt(shared.connect(), "run.StepScheduled"),
		clock,
		leaseMs,
	});
	await expect(stopped.start(wf, null, { runId: "charge" })).rejects.toThrow(
		"host stopped",
	);
	const other = host(clock);
	clock.advance(leaseMs - 1);
	await expect(other.resume(wf, "charge", null)).rejects.toMatchObject({
		code: "workflow.claimed",
	});
	expect(charges).toEqual([]);
	clock.advance(1);
	expect((await other.resume(wf, "charge", null)).result).toBe("charged");
	expect(charges).toHaveLength(1);
});

it("does not repeat an unfinished effect whose outcome is unknown", async () => {
	const { charges, wf, engine } = await stopAfterCharge();
	const steps = [{ index: 0, name: "charge" }];
	await expect(engine.resume(wf, "charge", null)).rejects.toMatchObject({
		code: "workflow.in-doubt",
		steps,
	});
	expect(await engine.inspect("charge")).toMatchObject({
		state: "in-doubt",
		steps,
	});
	expect(charges).toHaveLength(1);
});

it("repeats an unfinished effect under its recorded idempotency key", async () => {
	const { charges, wf, engine } = await stopAfterCharge({
		idempotencyKey: "order-7",
	});
	expect((await engine.resume(wf, "charge", null)).result).toBe("charged");
	expect(charges).toEqual(["order-7", "order-7"]);
});

it.each([
	{
		outcome: { kind: "completed", result: "found" } as const,
		handle: { status: "completed", result: "found" },
		charged: 1,
	},
	{
		outcome: { kind: "failed", message: "card declined" } as const,
		handle: { status: "failed", error: { message: "card declined" } },
		charged: 1,
	},
	{
		outcome: { kind: "not-applied" } as const,
		handle: { status: "completed", result: "charged" },
		charged: 2,
	},
])(
	"resumes after an operator settles a doubtful step as $outcome.kind",
	async ({ outcome, handle, charged }) => {
		const { charges, wf, engine } = await stopAfterCharge();
		await engine.settle("charge", 0, outcome);
		expect(await engine.resume(wf, "charge", null)).toMatchObject(handle);
		expect(charges).toHaveLength(charged);
		await expect(engine.settle("charge", 0, outcome)).rejects.toThrow(
			"not in doubt",
		);
	},
);

it("puts a permitted repeat back in doubt when that attempt is interrupted", async () => {
	const { charges, wf, engine } = await stopAfterCharge();
	await engine.settle("charge", 0, { kind: "not-applied" });
	const clock = manualClock(10_000);
	const interrupted = createWorkflowEngine({
		store: stopHostAt(shared.connect(), "run.StepCompleted"),
		clock,
		leaseMs,
	});
	await expect(interrupted.resume(wf, "charge", null)).rejects.toThrow(
		"host stopped",
	);
	clock.advance(leaseMs);
	await expect(host(clock).resume(wf, "charge", null)).rejects.toMatchObject({
		code: "workflow.in-doubt",
	});
	expect(charges).toHaveLength(2);
});

it("stops a paused host from starting effects after another host takes over", async () => {
	const pausedClock = manualClock();
	const otherClock = manualClock();
	const paused = gate();
	const wake = gate();
	const effects: string[] = [];
	function workflowOn(name: string, pause: () => Promise<void>) {
		return defineWorkflow({
			name: "takeover",
			async run(ctx) {
				await ctx.step("before", () => "before");
				await pause();
				return ctx.step("after", () => {
					effects.push(name);
					return name;
				});
			},
		});
	}
	const stale = host(pausedClock)
		.start(
			workflowOn("paused", async () => {
				paused.open();
				await wake.opened;
			}),
			null,
			{ runId: "takeover" },
		)
		.catch((error) => error);
	await paused.opened;
	otherClock.advance(leaseMs);
	const other = await host(otherClock).resume(
		workflowOn("other", async () => undefined),
		"takeover",
		null,
	);
	expect(other.result).toBe("other");
	wake.open();
	expect(await stale).toBeInstanceOf(Error);
	expect(effects).toEqual(["other"]);
});

it("renews the claim while a long effect runs", async () => {
	vi.useFakeTimers({ now: 0 });
	const first = createWorkflowEngine({ store: shared.connect(), leaseMs });
	const second = createWorkflowEngine({ store: shared.connect(), leaseMs });
	const finish = gate();
	const wf = defineWorkflow({
		name: "long",
		run: (ctx) =>
			ctx.step("long", async () => {
				await finish.opened;
				return "done";
			}),
	});
	const running = first.start(wf, null, { runId: "long" });
	await vi.advanceTimersByTimeAsync(leaseMs * 3);
	await expect(second.resume(wf, "long", null)).rejects.toMatchObject({
		code: "workflow.claimed",
	});
	finish.open();
	expect((await running).result).toBe("done");
	expect(vi.getTimerCount()).toBe(0);
});
