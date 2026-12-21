import { AsyncLocalStorage } from "node:async_hooks";
import { parseDelayMs } from "@hobo/core";
import { propertyOverlay } from "@hobo/core/scoped-overlay";
import {
	cloneAsJson,
	isJsonObject,
	type JsonValue,
	parseJsonValue,
} from "../json.js";
import { type WorkflowRunId, workflowRunId } from "../workflow-identity.js";
import { createDeterministicContext } from "./context.js";
import { digest, ReplayDivergenceError } from "./divergence.js";
import { stableStringify } from "./equivalence.js";
import { nextEnvelope, recordEffect } from "./recorder.js";
import { canonicalStateBytes } from "./replayer.js";
import { createInMemoryEventStore } from "./store.js";

export interface WorkflowHandlers<S, A> {
	name: string;
	initialState(args: A): S;
	onStart?: (ctx: RuntimeContext, state: S, args: A) => S | Promise<S>;
	onHook?: (
		ctx: RuntimeContext,
		state: S,
		payload: JsonValue,
	) => S | Promise<S>;
	onTimer?: (ctx: RuntimeContext, state: S, timer: TimerRef) => S | Promise<S>;
}

export interface RuntimeContext {
	runId: string;
	seed: string;
	now(): string;
	random(label?: string): number;
	step<T>(name: string, fn: () => Promise<T> | T): Promise<T>;
	sleep(delayMs: number, options?: { id?: string; label?: string }): TimerRef;
	emit(type: string, data?: JsonValue): { type: string; data: JsonValue };
	waitForHook(name?: string): HookRef;
}

export interface TimerRef {
	timerId: string;
	label?: string;
	fireAt: string;
}

export interface HookRef {
	name: string;
	waitingAt: string;
}

export interface RunRef {
	runId: WorkflowRunId;
}

export interface TestRuntime {
	start<S, A>(workflow: WorkflowHandlers<S, A>, args: A): Promise<RunRef>;
	resumeHook(run: RunRef, payload: JsonValue): Promise<RunRef>;
	state<S>(run: RunRef): Promise<S>;
	replay<S>(run: RunRef): Promise<S>;
	clock: { advance(ms: number): Promise<void>; now(): string };
}

interface RunRecord<S, A> {
	runId: WorkflowRunId;
	workflow: WorkflowHandlers<S, A>;
	args: A;
	state: S;
	streamId: string;
	nextSeq: number;
	stepIndex: number;
	timers: TimerRecord[];
	trace: TraceEntry[];
	startedAtMs: number;
	atMs: number;
	recorded?: readonly TraceEntry[];
}

interface TimerRecord {
	timerId: string;
	label?: string;
	delayMs: number;
	fireAtMs: number;
	fired: boolean;
}

type TraceEntry =
	| { type: "checkpoint"; stateDigest: string; steps: number }
	| { type: "emitted"; name: string; dataDigest: string }
	| { type: "hook.waiting"; hook: HookRef; atMs: number }
	| {
			type: "timer.scheduled";
			timerId: string;
			label?: string;
			delayMs: number;
			fireAtMs: number;
	  }
	| {
			type: "timer.fired";
			timerId: string;
			label?: string;
			atMs: number;
			fireAtMs: number;
	  }
	| { type: "hook.resumed"; payload: JsonValue; atMs: number };

export function defineWorkflow<S, A>(
	name: string,
	handlers: Omit<WorkflowHandlers<S, A>, "name">,
) {
	return Object.freeze({ ...handlers, name });
}

export function testRuntime(
	options: { seed?: string; startInstant?: string } = {},
): TestRuntime {
	const store = createInMemoryEventStore();
	const seed = options.seed ?? "runtime-local-test-seed";
	let nowMs = Date.parse(options.startInstant ?? "2026-06-26T00:00:00.000Z");
	let timerSeq = 1;
	const runs = new Map<string, RunRecord<JsonValue, JsonValue>>();

	async function appendRunEvent<S, A>(
		run: RunRecord<S, A>,
		type: string,
		data: JsonValue,
	) {
		run.nextSeq += 1;
		await recordEffect(
			store,
			nextEnvelope(run.streamId, run.nextSeq, type, data, {
				ts: formatInstant(nowMs),
				meta: { idempotencyKey: `${run.runId}:${type}:${run.nextSeq}` },
			}),
			run.nextSeq - 1,
		);
	}

	function createCtx<S, A>(
		run: RunRecord<S, A>,
		record: boolean,
	): RuntimeContext {
		const orchestrationKey = `${run.streamId}:orchestration`;
		const seeded = createDeterministicContext({
			seed,
			mode: record ? "live" : "replay",
			eventKey: orchestrationKey,
		});
		return Object.freeze({
			runId: run.runId,
			seed,
			now: () => formatInstant(run.atMs),
			random: (label?: string) => seeded.random(label),
			async step<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
				const index = run.stepIndex;
				if (record) {
					await appendRunEvent(run, "run.StepScheduled", { name, index });
					const result = await fn();
					await appendRunEvent(
						run,
						"run.StepCompleted",
						cloneAsJson({ name, index, result }),
					);
					run.stepIndex += 1;
					return result;
				}
				const events = await store.readStream(run.streamId);
				const completed = events.find(
					(event) =>
						event.type === "run.StepCompleted" &&
						event.data &&
						isJsonObject(event.data) &&
						(event.data as { name?: string; index?: number }).name === name &&
						(event.data as { name?: string; index?: number }).index === index,
				);
				if (!completed) {
					throw new ReplayDivergenceError({
						runId: run.runId,
						liveState: { missingStep: name, index },
						replayState: {},
						liveOrder: events.map((event) => event.type),
						replayOrder: [],
					});
				}
				run.stepIndex += 1;
				return (completed.data as { result: T }).result;
			},
			sleep(delayMs: number, options: { id?: string; label?: string } = {}) {
				parseDelayMs(delayMs);
				const expected = run.recorded?.[run.trace.length];
				const timerId =
					options.id ??
					(record
						? `timer-${timerSeq++}`
						: expected?.type === "timer.scheduled"
							? expected.timerId
							: "missing");
				const timer: TimerRecord = {
					timerId,
					delayMs,
					fireAtMs: run.atMs + delayMs,
					fired: false,
				};
				if (options.label !== undefined) {
					timer.label = options.label;
				}
				run.timers.push(timer);
				const scheduled: TraceEntry = {
					type: "timer.scheduled",
					timerId,
					delayMs,
					fireAtMs: timer.fireAtMs,
				};
				if (timer.label !== undefined) {
					scheduled.label = timer.label;
				}
				run.trace.push(scheduled);
				return toTimerRef(timer);
			},
			emit(type: string, data: JsonValue = {}) {
				run.trace.push({
					type: "emitted",
					name: type,
					dataDigest: digest(data),
				});
				return { type, data };
			},
			waitForHook(name = "default") {
				const hook = { name, waitingAt: formatInstant(run.atMs) };
				run.trace.push({
					type: "hook.waiting",
					hook: clone(hook),
					atMs: run.atMs,
				});
				return hook;
			},
		});
	}

	async function applyHandler<S, A, I>(
		run: RunRecord<S, A>,
		handler:
			| ((ctx: RuntimeContext, state: S, input: I) => S | Promise<S>)
			| undefined,
		input: I,
		record: boolean,
	) {
		if (!handler) {
			return;
		}
		if (record) run.atMs = nowMs;
		const ctx = createCtx(run, record);
		const next = await handler(ctx, clone(run.state), input);
		if (next !== undefined) {
			run.state = clone(next);
		}
		run.trace.push({
			type: "checkpoint",
			stateDigest: digest(run.state),
			steps: run.stepIndex,
		});
	}

	async function replayRunRecord<S, A>(run: RunRecord<S, A>) {
		return withReplayAmbientPoisoning(async () => {
			const replay: RunRecord<S, A> = {
				...run,
				state: run.workflow.initialState(clone(run.args)),
				stepIndex: 0,
				timers: [],
				trace: [],
				recorded: run.trace,
				atMs: run.startedAtMs,
			};

			await applyHandler(replay, run.workflow.onStart, clone(run.args), false);
			for (const entry of run.trace) {
				if (entry.type === "hook.resumed" || entry.type === "timer.fired") {
					replay.atMs = entry.atMs;
					replay.trace.push(entry);
				}
				if (entry.type === "hook.resumed") {
					await applyHandler(
						replay,
						run.workflow.onHook,
						clone(entry.payload),
						false,
					);
				} else if (entry.type === "timer.fired") {
					await applyHandler(
						replay,
						run.workflow.onTimer,
						toTimerRef({
							timerId: entry.timerId,
							delayMs: 0,
							fireAtMs: entry.fireAtMs,
							fired: true,
							...(entry.label !== undefined
								? { label: entry.label }
								: undefined),
						}),
						false,
					);
				}
			}
			return replay;
		});
	}

	return {
		clock: {
			now() {
				return formatInstant(nowMs);
			},
			async advance(ms: number) {
				nowMs += parseDelayMs(ms);
				for (const run of runs.values()) {
					for (const timer of [...run.timers].sort(
						(a, b) => a.fireAtMs - b.fireAtMs,
					)) {
						if (!timer.fired && timer.fireAtMs <= nowMs) {
							timer.fired = true;
							run.trace.push({
								type: "timer.fired",
								timerId: timer.timerId,
								atMs: nowMs,
								fireAtMs: timer.fireAtMs,
								...(timer.label !== undefined
									? { label: timer.label }
									: undefined),
							});
							await applyHandler(
								run,
								run.workflow.onTimer,
								toTimerRef(timer),
								true,
							);
						}
					}
				}
			},
		},

		async start<S, A>(
			workflow: WorkflowHandlers<S, A>,
			args: A,
		): Promise<RunRef> {
			const runId = workflowRunId(`run-${runs.size + 1}`);
			const run: RunRecord<S, A> = {
				runId,
				startedAtMs: nowMs,
				atMs: nowMs,
				workflow,
				args: clone(args),
				state: workflow.initialState(clone(args)),
				streamId: `run/${runId}`,
				nextSeq: 0,
				stepIndex: 0,
				timers: [],
				trace: [],
			};
			runs.set(runId, run as never);
			await appendRunEvent(run, "run.Started", cloneAsJson({ seed, args }));
			await applyHandler(run, workflow.onStart, clone(args), true);
			return { runId };
		},

		async resumeHook(runRef, payload) {
			const run = getRun(runs, runRef);
			run.trace.push({
				type: "hook.resumed",
				payload: clone(payload),
				atMs: nowMs,
			});
			await appendRunEvent(run, "run.HookResumed", { payload });
			await applyHandler(run, run.workflow.onHook, clone(payload), true);
			return { runId: run.runId };
		},

		async state<S>(runRef: RunRef): Promise<S> {
			return clone(getRun(runs, runRef).state) as S;
		},

		async replay<S>(runRef: RunRef): Promise<S> {
			const run = getRun(runs, runRef);
			const replayed = await replayRunRecord(run);
			const mismatch = run.trace.findIndex(
				(entry, index) =>
					canonicalStateBytes(entry) !==
					canonicalStateBytes(replayed.trace[index]),
			);
			if (
				mismatch >= 0 ||
				run.trace.length !== replayed.trace.length ||
				canonicalStateBytes(run.state) !== canonicalStateBytes(replayed.state)
			) {
				const index = mismatch >= 0 ? mismatch : run.trace.length;
				throw new ReplayDivergenceError({
					runId: run.runId,
					liveState: run.trace[index] ?? run.state,
					replayState: replayed.trace[index] ?? replayed.state,
					liveOrder: run.trace.map((entry) => entry.type),
					replayOrder: replayed.trace.map((entry) => entry.type),
					firstDivergentEventKey: `${run.streamId}:${index}:${run.trace[index]?.type ?? "end"}`,
				});
			}

			return clone(replayed.state) as S;
		},
	};
}

export { canonicalStateBytes, ReplayDivergenceError, stableStringify };

function toTimerRef(timer: TimerRecord): TimerRef {
	const ref: TimerRef = {
		timerId: timer.timerId,
		fireAt: formatInstant(timer.fireAtMs),
	};
	if (timer.label !== undefined) {
		ref.label = timer.label;
	}
	return ref;
}

function getRun(
	runs: Map<string, RunRecord<JsonValue, JsonValue>>,
	runRef: RunRef,
) {
	const run = runs.get(runRef.runId);
	if (!run) {
		throw new TypeError(`unknown run ${runRef.runId}`);
	}
	return run;
}

function formatInstant(ms: number): string {
	return new Date(ms).toISOString();
}

function clone<T>(value: T): T {
	if (structuredClone instanceof Function) {
		return structuredClone(value);
	}
	const cloned = parseJsonValue(JSON.stringify(value));
	return cloned as T;
}

const replayScope = new AsyncLocalStorage<boolean>();
const clocks = propertyOverlay(Date);
const randoms = propertyOverlay(Math);

async function withReplayAmbientPoisoning<T>(
	callback: () => Promise<T>,
): Promise<T> {
	const now = Date.now;
	const random = Math.random;
	const clock = clocks.open({
		now: () => (replayScope.getStore() ? 2_000_000_000_000 : now()),
	});
	try {
		const entropy = randoms.open({
			random: () => (replayScope.getStore() ? 0.999999999 : random()),
		});
		try {
			return await replayScope.run(true, callback);
		} finally {
			entropy.close();
		}
	} finally {
		clock.close();
	}
}
