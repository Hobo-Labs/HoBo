import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	type Capability,
	type CtxEffects,
	createRuntimeContext,
	type RuntimeContext,
	type StepOptions,
	type TokenBroker,
} from "./ctx.js";
import {
	type InterruptedStep,
	WorkflowExecutionAborted,
	WorkflowFailure,
	WorkflowInDoubt,
	WorkflowRunClaimed,
} from "./errors.js";
import {
	cloneAsJson,
	isJsonString,
	type JsonBag,
	type JsonValue,
} from "./json.js";
import {
	type ResolveActorPlacementInput,
	resolveActorPlacement,
} from "./placement.js";
import type { ActorHost, RuntimeClock } from "./ports.js";
import {
	type ReplayCommand,
	type ReplayCommandTree,
	type ReplayEmitCommand,
	type ReplaySleepCommand,
	type ReplayStepCommand,
	readReplayCommandTree,
} from "./replay/command-tree.js";
import { createDeterministicContext } from "./replay/context.js";
import { validateJournalHistory } from "./replay/journal-history.js";
import {
	captureJournalStream,
	snapshotJournalData,
} from "./replay/journal-stream.js";
import { nextEnvelope, recordEffect } from "./replay/recorder.js";
import type { WorkflowDefinition as ReplayWorkflowDefinition } from "./replay/replayer.js";
import {
	createInMemoryEventStore,
	type EventStoreWriter,
} from "./replay/store.js";
import { runWithRetries } from "./step.js";
import type { WitTokenHandle, WitTokenRequest } from "./wit.js";
import {
	type WorkflowName,
	type WorkflowRunId,
	type WorkflowSeed,
	workflowRunId,
	workflowSeed,
} from "./workflow-identity.js";
import {
	captureWorkflowInput,
	captureWorkflowResult,
	type ExecutionClaim,
	isNonEmptyPrimitiveString,
	parseRunCompletedFact,
	parseRunExecutionClaimedFact,
	parseRunFailedFact,
	parseRunStartedFact,
	readJournaledWorkflowResult,
	terminalCompletedHandleResult,
} from "./workflow-value.js";

const DURABILITY_CAPABILITIES: readonly Capability[] = [
	"step",
	"sleep",
	"emit",
];

export interface WorkflowContext extends RuntimeContext {
	readonly runId: string;
	readonly seed: string;
}

export interface WorkflowDefinition<A, R> {
	readonly name: WorkflowName;
	readonly capabilities: ReadonlySet<Capability>;
	readonly tools: Readonly<
		Record<string, (input: JsonValue) => Promise<JsonValue> | JsonValue>
	>;
	run(ctx: WorkflowContext, args: A): Promise<R> | R;
}

export interface DefineWorkflowInput<A, R> {
	name: WorkflowName;
	capabilities?: Iterable<Capability>;
	tools?: Record<string, (input: JsonValue) => Promise<JsonValue> | JsonValue>;
	run(ctx: WorkflowContext, args: A): Promise<R> | R;
}

export function defineWorkflow<A, R>(
	input: DefineWorkflowInput<A, R>,
): WorkflowDefinition<A, R> {
	return Object.freeze({
		name: input.name,
		// SAFETY: assertion to ` Set([ ...DURABILITY_CAPABILITIES, ...(input.capabilities ?? []), ]) as ReadonlySet<Capability>, ` is required at this boundary.
		capabilities: new Set([
			...DURABILITY_CAPABILITIES,
			...(input.capabilities ?? []),
		]) as ReadonlySet<Capability>,
		tools: Object.freeze({ ...input.tools }),
		run: input.run,
	});
}

function captureWorkflowDefinition<A, R>(
	definition: WorkflowDefinition<A, R>,
): WorkflowDefinition<A, R> {
	const name = definition.name;
	const run = definition.run;
	try {
		Function.prototype.toString.call(run);
	} catch {
		throw new TypeError("workflow run must be callable");
	}
	const capabilities = new Set(definition.capabilities);
	const tools = Object.freeze({ ...definition.tools });
	return Object.freeze({
		name,
		capabilities,
		tools,
		run: (ctx: WorkflowContext, args: A) =>
			Function.prototype.call.call(run, definition, ctx, args),
	});
}

export function workflow<A, R>(
	name: WorkflowName,
	run: (ctx: WorkflowContext, args: A) => Promise<R> | R,
	options: Omit<DefineWorkflowInput<A, R>, "name" | "run"> = {},
): WorkflowDefinition<A, R> {
	return defineWorkflow({ name, run, ...options });
}

export type RunStatus = "completed" | "failed";

export interface WorkflowRunHandle<R> {
	runId: WorkflowRunId;
	status: RunStatus;
	result: R | undefined;
	error: { code: string; message: string; step?: string } | undefined;
}

export interface WorkflowEngineOptions {
	store?: EventStoreWriter;
	seed?: WorkflowSeed;
	clock?: RuntimeClock;
	wait?: (delayMs: number) => Promise<void>;
	actors?: ResolveActorPlacementInput;
	leaseMs?: number;
	tokenBroker?: TokenBroker;
}

export type WorkflowRunState =
	| { readonly state: "completed" | "failed" | "stopped" }
	| { readonly state: "claimed"; readonly leaseUntilMs: number }
	| { readonly state: "sleeping"; readonly wakeAtMs: number }
	| { readonly state: "in-doubt"; readonly steps: readonly InterruptedStep[] };

export type WorkflowRunInspection = WorkflowRunState & {
	readonly workflowName: string;
	readonly args: JsonValue;
};

export type InterruptedStepOutcome =
	| { readonly kind: "completed"; readonly result?: JsonValue }
	| { readonly kind: "failed"; readonly message: string }
	| { readonly kind: "not-applied" };

export interface WorkflowEngine {
	readonly store: EventStoreWriter;
	start<A, R>(
		def: WorkflowDefinition<A, R>,
		args: A,
		options?: { runId?: WorkflowRunId },
	): Promise<WorkflowRunHandle<R>>;
	resume<A, R>(
		def: WorkflowDefinition<A, R>,
		runId: WorkflowRunId,
		args: A,
	): Promise<WorkflowRunHandle<R>>;
	inspect(runId: WorkflowRunId): Promise<WorkflowRunInspection>;
	settle(
		runId: WorkflowRunId,
		stepIndex: number,
		outcome: InterruptedStepOutcome,
	): Promise<void>;
	journal(runId: WorkflowRunId): Promise<{ type: string; data: JsonValue }[]>;
	toReplayDefinition<A, R>(
		def: WorkflowDefinition<A, R>,
	): ReplayWorkflowDefinition<R | null, A>;
}

const DEFAULT_TOKEN_BROKER: TokenBroker = (request: WitTokenRequest) =>
	({
		ref: `stub://${request.provider}/${request.scope}`,
	}) satisfies WitTokenHandle;

type TreeCommandSelection<C extends ReplayCommand> = {
	command: C;
	recorded: boolean;
};

type WorkflowExecutionLease = {
	pending: number;
	finished: boolean;
	executionId: string | undefined;
	releaseIfDrained(): void;
};

const ABANDONED_CLAIMS = new WeakMap<EventStoreWriter, Set<string>>();

function abandonClaim(store: EventStoreWriter, executionId: string): void {
	const abandoned = ABANDONED_CLAIMS.get(store) ?? new Set();
	abandoned.add(executionId);
	ABANDONED_CLAIMS.set(store, abandoned);
}

const ACTIVE_WORKFLOW_RUNS = new WeakMap<
	EventStoreWriter,
	Map<string, WorkflowExecutionLease>
>();

function claimWorkflowExecution(
	store: EventStoreWriter,
	runId: string,
): WorkflowExecutionLease {
	let active = ACTIVE_WORKFLOW_RUNS.get(store);
	if (!active) {
		active = new Map();
		ACTIVE_WORKFLOW_RUNS.set(store, active);
	}
	if (active.has(runId))
		throw new Error(`workflow ${runId} is already executing for this store`);
	const runs = active;
	const lease: WorkflowExecutionLease = {
		pending: 0,
		finished: false,
		executionId: undefined,
		releaseIfDrained() {
			if (!lease.finished || lease.pending !== 0) return;
			if (runs.get(runId) !== lease) return;
			if (lease.executionId !== undefined)
				abandonClaim(store, lease.executionId);
			runs.delete(runId);
			if (runs.size === 0 && ACTIVE_WORKFLOW_RUNS.get(store) === runs)
				ACTIVE_WORKFLOW_RUNS.delete(store);
		},
	};
	runs.set(runId, lease);
	return lease;
}

const MAX_COMMAND_INDEX = 1_000_000;
const DEFAULT_LEASE_MS = 300_000;
const DEFAULT_WORKFLOW_SEED = workflowSeed("hobo-runtime-authoring-seed");

function placeWorkflowActors(actors: ResolveActorPlacementInput): ActorHost {
	const { inbox } = actors.actorRequirements;
	if (inbox !== "none")
		throw new Error(
			`workflow signals append directly to actor state and cannot provide inbox '${inbox}'`,
		);
	return resolveActorPlacement(actors).host;
}

export function createWorkflowEngine(
	options: WorkflowEngineOptions = {},
): WorkflowEngine {
	const store = options.store ?? createInMemoryEventStore();
	const seed = options.seed ?? DEFAULT_WORKFLOW_SEED;
	const tokenBroker = options.tokenBroker ?? DEFAULT_TOKEN_BROKER;
	const actorHost = options.actors && placeWorkflowActors(options.actors);
	const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
	if (!Number.isSafeInteger(leaseMs) || leaseMs < 3 || leaseMs > 2_147_483_647)
		throw new TypeError("workflow lease must be 3 to 2147483647 milliseconds");
	const wait =
		options.wait ??
		((delayMs: number) =>
			new Promise<void>((resolve) => setTimeout(resolve, delayMs)));

	function nowMs(): number {
		const value = options.clock?.nowMs() ?? Date.now();
		if (!Number.isSafeInteger(value) || value < 0) {
			throw new Error(
				"workflow sleep clock must return a nonnegative safe integer",
			);
		}
		return value;
	}

	function makeDeadline(delayMs: number) {
		const scheduledAtMs = nowMs();
		const deadlineMs = scheduledAtMs + delayMs;
		if (!Number.isSafeInteger(deadlineMs)) {
			throw new Error("workflow sleep deadline exceeds the safe integer range");
		}
		return { scheduledAtMs, deadlineMs };
	}

	function newClaim(executionId: string = randomUUID()): ExecutionClaim {
		return { executionId, leaseUntilMs: makeDeadline(leaseMs).deadlineMs };
	}

	async function readRun(runId: WorkflowRunId) {
		const streamId = `run/${runId}`;
		const journal = captureJournalStream(
			await store.readStream(streamId),
			streamId,
		);
		validateJournalHistory(journal, runId);
		const started = journal[0];
		if (started?.type !== "run.Started") {
			throw new Error(`missing run.Started for ${runId}`);
		}
		return {
			streamId,
			journal,
			started: parseRunStartedFact(snapshotJournalData(started.data)),
			tree: readReplayCommandTree(journal, runId),
		};
	}

	function interruptedState(tree: ReplayCommandTree): WorkflowRunState {
		const { claim } = tree;
		const current = nowMs();
		if (
			claim &&
			claim.leaseUntilMs > current &&
			!ABANDONED_CLAIMS.get(store)?.has(claim.executionId)
		)
			return { state: "claimed", leaseUntilMs: claim.leaseUntilMs };
		const steps = [...tree.steps.values()]
			.filter((step) => step.active && step.inDoubt)
			.map(({ index, name }) => ({ index, name }));
		if (steps.length > 0) return { state: "in-doubt", steps };
		const deadlines = [...tree.sleeps.values()]
			.filter((sleep) => !sleep.completed)
			.map((sleep) => sleep.deadlineMs);
		const wakeAtMs = Math.min(...deadlines) + (claim ? leaseMs : 0);
		if (deadlines.length > 0 && wakeAtMs > current)
			return { state: "sleeping", wakeAtMs };
		return { state: "stopped" };
	}

	function assertResumable(tree: ReplayCommandTree, runId: string): void {
		const run = interruptedState(tree);
		if (run.state === "claimed")
			throw new WorkflowRunClaimed(runId, run.leaseUntilMs);
		if (run.state === "in-doubt") throw new WorkflowInDoubt(runId, run.steps);
	}

	async function execute<A, R>(
		def: WorkflowDefinition<A, R>,
		runId: WorkflowRunId,
		args: A,
		lease: WorkflowExecutionLease,
	): Promise<WorkflowRunHandle<R>> {
		const { streamId, journal, started, tree } = await readRun(runId);
		let seq = journal.at(-1)?.seq ?? 0;
		if (!Number.isSafeInteger(seq) || seq < 0) {
			throw new Error("invalid workflow journal sequence");
		}
		if (!isDeepStrictEqual(started.args, cloneAsJson(args))) {
			throw new Error(`workflow input differs from run.Started for ${runId}`);
		}
		if (started.workflowName !== def.name) {
			throw new Error(`workflow name differs from run.Started for ${runId}`);
		}
		const terminal = journal.at(-1);
		if (
			terminal &&
			(terminal.type === "run.Completed" || terminal.type === "run.Failed")
		) {
			const data = snapshotJournalData(terminal.data);
			if (terminal.type === "run.Completed") {
				const stored = parseRunCompletedFact(data);
				const result = terminalCompletedHandleResult<R>(
					readJournaledWorkflowResult(stored),
				);
				return { runId, status: "completed", result, error: undefined };
			}
			const failedFact = parseRunFailedFact(data);
			const failure: NonNullable<WorkflowRunHandle<R>["error"]> = {
				code: "workflow.failed",
				message: failedFact.message,
			};
			if (failedFact.step !== undefined) failure.step = failedFact.step;
			return {
				runId,
				status: "failed",
				result: undefined,
				error: failure,
			};
		}
		const runSeed = started.seed;
		if (lease.executionId === undefined) assertResumable(tree, runId);

		let claim =
			lease.executionId !== undefined && tree.claim ? tree.claim : newClaim();
		let appendTail: Promise<void> = Promise.resolve();
		let appendFailed = false;
		type JournalAppendFailure = unknown;
		let appendFailure: JournalAppendFailure;
		function poison(error: JournalAppendFailure): never {
			if (!appendFailed) {
				appendFailed = true;
				appendFailure = error;
			}
			throw appendFailure;
		}
		function abortHistory(message: string): never {
			return poison(new WorkflowExecutionAborted(message));
		}
		function assertHealthy(): void {
			if (appendFailed) throw appendFailure;
		}
		async function appendNext(
			type: string,
			payload: JsonValue,
			extraMeta?: JsonBag,
		): Promise<number> {
			if (seq >= Number.MAX_SAFE_INTEGER) {
				throw new Error("workflow journal sequence exhausted");
			}
			const nextSeq = seq + 1;
			const envelope = nextEnvelope(streamId, nextSeq, type, payload, {
				meta: {
					idempotencyKey: `${runId}:${type}:${nextSeq}`,
					...extraMeta,
				},
			});
			await recordEffect(store, envelope, seq);
			seq = nextSeq;
			journal.push(envelope);
			return seq;
		}
		async function claimRun(): Promise<number> {
			const next = newClaim(claim.executionId);
			await appendNext("run.ExecutionClaimed", cloneAsJson(next));
			claim = next;
			lease.executionId = next.executionId;
			return seq;
		}
		let renewalUncertain = false;
		async function confirmRenewal(): Promise<void> {
			const events = await store.readStream(streamId);
			const last = events.at(-1);
			if (last?.seq === seq + 1 && last.type === "run.ExecutionClaimed") {
				const recorded = parseRunExecutionClaimedFact(
					snapshotJournalData(last.data),
				);
				if (recorded.executionId === lease.executionId) {
					journal.push(last);
					seq = last.seq;
					claim = recorded;
				}
			}
			if (last?.seq !== seq)
				throw new Error(`workflow ${runId} was taken over by another host`);
			renewalUncertain = false;
		}
		function renewWhileRunning(): void {
			appendTail = appendTail.then(async () => {
				if (appendFailed) return;
				try {
					if (renewalUncertain) await confirmRenewal();
					await claimRun();
				} catch {
					renewalUncertain = true;
				}
			});
		}
		function enqueue(write: () => Promise<number>): Promise<number> {
			const pending = appendTail.then(async () => {
				if (appendFailed) throw appendFailure;
				try {
					if (renewalUncertain) await confirmRenewal();
					return await write();
				} catch (error) {
					appendFailed = true;
					appendFailure = error;
					throw error;
				}
			});
			appendTail = pending.then(
				() => undefined,
				() => undefined,
			);
			return pending;
		}
		function appendEvent<T>(
			type: string,
			data: T,
			extraMeta?: JsonBag,
		): Promise<number> {
			let snapshot:
				| { ok: true; value: JsonValue }
				| { ok: false; error: unknown };
			try {
				snapshot = { ok: true, value: cloneAsJson(data) };
			} catch (error) {
				snapshot = { ok: false, error };
			}
			const endsRun = type === "run.Completed" || type === "run.Failed";
			return enqueue(async () => {
				if (lease.executionId === undefined || (!endsRun && isClaimDue()))
					await claimRun();
				if (!snapshot.ok) throw snapshot.error;
				return appendNext(type, snapshot.value, extraMeta);
			});
		}
		function isClaimDue(): boolean {
			return (
				lease.executionId === undefined ||
				claim.leaseUntilMs - nowMs() < leaseMs / 2
			);
		}
		async function keepClaim(): Promise<void> {
			if (!isClaimDue()) return;
			await enqueue(async () => (isClaimDue() ? claimRun() : seq));
		}
		async function releaseClaim(): Promise<void> {
			if (lease.executionId === undefined || lease.pending !== 0) return;
			try {
				const { journal: current, tree: latest } = await readRun(runId);
				if (latest.claim?.executionId !== lease.executionId) return;
				await recordEffect(
					store,
					nextEnvelope(streamId, current.length + 1, "run.ExecutionReleased", {
						executionId: lease.executionId,
					}),
					current.length,
				);
				lease.executionId = undefined;
			} catch {
				return;
			}
		}
		let runningSteps = 0;
		let heartbeat: ReturnType<typeof setInterval> | undefined;
		async function whileClaimed<T>(run: () => Promise<T>): Promise<T> {
			runningSteps += 1;
			heartbeat ??= setInterval(renewWhileRunning, Math.floor(leaseMs / 3));
			try {
				return await run();
			} finally {
				runningSteps -= 1;
				if (runningSteps === 0) {
					clearInterval(heartbeat);
					heartbeat = undefined;
				}
			}
		}

		let stepIndex = tree.steps.size;
		let sleepIndex = tree.sleeps.size;
		let emitIndex = tree.emits;
		type CommandScope = {
			index: number | null;
			parent: CommandScope | null;
			active: boolean;
			pending: number;
			commands: ReplayCommand[];
			cursor: number;
		};
		const rootScope: CommandScope = {
			index: null,
			parent: null,
			active: true,
			pending: 0,
			commands: tree.roots,
			cursor: 0,
		};
		const stepScope = new AsyncLocalStorage<CommandScope>();
		function unconsumedMessage(command: ReplayCommand): string {
			if (command.kind === "sleep")
				return "unconsumed scheduled sleep (orphan SleepScheduled)";
			if (command.kind === "emit") return "unconsumed workflow event";
			if (command.terminal)
				return `unconsumed step outcome (${command.terminal.kind === "completed" ? "run.StepCompleted" : "run.StepFailed"})`;
			return "unconsumed scheduled step (orphan StepScheduled)";
		}
		function assertScopeConsumed(scope: CommandScope): void {
			const remaining = scope.commands[scope.cursor];
			if (remaining)
				abortHistory(
					`${unconsumedMessage(remaining)} for ${runId}: unconsumed workflow command at index ${scope.cursor}`,
				);
		}
		function diverged(scope: CommandScope, detail: string): never {
			return abortHistory(
				`${detail} for ${runId}: workflow command history diverged at index ${scope.cursor}`,
			);
		}
		function nextIndex(current: number, kind: string): number {
			if (current > MAX_COMMAND_INDEX)
				abortHistory(`invalid ${kind} journal for ${runId}`);
			return current;
		}
		function nextTreeStep(
			scope: CommandScope,
			name: string,
			idempotencyKey: string | undefined,
		): TreeCommandSelection<ReplayStepCommand> {
			const previous = scope.commands[scope.cursor];
			if (previous) {
				if (previous.kind !== "step" || previous.name !== name) {
					diverged(scope, "step name differs from journal");
				}
				if (
					!previous.terminal &&
					previous.idempotencyKey !== undefined &&
					previous.idempotencyKey !== idempotencyKey
				)
					diverged(scope, "step idempotency key differs from journal");
				scope.cursor += 1;
				return { command: previous, recorded: true };
			}
			const next: ReplayStepCommand = {
				kind: "step",
				index: nextIndex(stepIndex++, "step"),
				name,
				parent: scope.index,
				active: true,
				idempotencyKey,
				inDoubt: false,
				terminal: undefined,
				children: [],
			};
			scope.commands.push(next);
			scope.cursor += 1;
			return { command: next, recorded: false };
		}
		function nextTreeSleep(
			scope: CommandScope,
			delayMs: number,
			label: string | undefined,
		): TreeCommandSelection<ReplaySleepCommand> {
			const previous = scope.commands[scope.cursor];
			if (previous) {
				if (
					previous.kind !== "sleep" ||
					previous.delayMs !== delayMs ||
					previous.label !== label
				) {
					diverged(scope, "sleep schedule diverged on replay");
				}
				scope.cursor += 1;
				return { command: previous, recorded: true };
			}
			const deadline = makeDeadline(delayMs);
			const next: ReplaySleepCommand = {
				kind: "sleep",
				index: nextIndex(sleepIndex++, "sleep"),
				delayMs,
				label,
				parent: scope.index,
				deadlineMs: deadline.deadlineMs,
				completed: false,
			};
			scope.commands.push(next);
			scope.cursor += 1;
			return { command: next, recorded: false };
		}
		function nextTreeEmit(
			scope: CommandScope,
			type: string,
			data: JsonValue,
		): ReplayEmitCommand {
			const previous = scope.commands[scope.cursor];
			if (previous) {
				if (
					previous.kind !== "emit" ||
					previous.type !== type ||
					!isDeepStrictEqual(previous.data, data)
				) {
					diverged(scope, "workflow event differs from journal");
				}
				scope.cursor += 1;
				return previous;
			}
			const next: ReplayEmitCommand = {
				kind: "emit",
				index: emitIndex++,
				parent: scope.index,
				type,
				data,
				seq: undefined,
			};
			scope.commands.push(next);
			scope.cursor += 1;
			return next;
		}
		function requireOpen(scope: CommandScope): void {
			for (
				let current: CommandScope | null = scope;
				current;
				current = current.parent
			) {
				if (!current.active)
					throw new WorkflowExecutionAborted(
						"workflow command parent is closed",
					);
			}
			assertHealthy();
		}
		async function command<T>(
			fn: (scope: CommandScope) => Promise<T>,
		): Promise<T> {
			const scope = stepScope.getStore() ?? rootScope;
			requireOpen(scope);
			scope.pending += 1;
			lease.pending += 1;
			try {
				return await fn(scope);
			} finally {
				scope.pending -= 1;
				lease.pending -= 1;
				lease.releaseIfDrained();
			}
		}
		async function runInScope<T>(
			scope: CommandScope,
			fn: () => Promise<T> | T,
		): Promise<T> {
			let outcome: { ok: true; value: T } | { ok: false; error: unknown };
			try {
				outcome = { ok: true, value: await stepScope.run(scope, fn) };
			} catch (error) {
				outcome = { ok: false, error };
			}
			scope.active = false;
			if (scope.pending > 0) {
				if (!appendFailed) {
					appendFailed = true;
					appendFailure = new WorkflowExecutionAborted(
						"workflow parent finished with outstanding durable commands",
					);
				}
				throw new WorkflowExecutionAborted(
					"workflow parent finished with outstanding durable commands",
				);
			}
			if (!outcome.ok) {
				if (appendFailed)
					throw new WorkflowExecutionAborted("workflow journal append failed");
				throw outcome.error;
			}
			assertScopeConsumed(scope);
			return outcome.value;
		}
		const deterministic = createDeterministicContext({
			seed: runSeed,
			mode: "live",
			eventKey: `${streamId}:orchestration`,
		});

		const effects: CtxEffects = {
			async step<T>(
				name: string,
				fn: () => Promise<T> | T,
				opts?: StepOptions,
			): Promise<T> {
				const idempotencyKey = opts?.idempotencyKey;
				if (
					idempotencyKey !== undefined &&
					!isNonEmptyPrimitiveString(idempotencyKey)
				)
					throw new TypeError(
						"step idempotency key must be a non-empty string",
					);
				return command(async (scope) => {
					const parentStepIndex = scope.index;
					const { command: treeStep, recorded } = nextTreeStep(
						scope,
						name,
						idempotencyKey,
					);
					const index = treeStep.index;
					if (treeStep.terminal?.kind === "completed") {
						const result = treeStep.terminal.result;
						// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: the journal stores the JSON-normalized step result.
						return (
							result === undefined ? undefined : cloneAsJson(result)
						) as T;
					}
					if (treeStep.terminal?.kind === "failed") {
						throw new WorkflowFailure(treeStep.terminal.message, {
							step: name,
						});
					}
					if (!recorded) {
						const data: JsonBag = { name, index, parentStepIndex };
						if (idempotencyKey !== undefined)
							data.idempotencyKey = idempotencyKey;
						await appendEvent("run.StepScheduled", data);
					}
					requireOpen(scope);
					let attemptScope: CommandScope | undefined;
					try {
						const value = await whileClaimed(() =>
							runWithRetries(
								name,
								async () => {
									await keepClaim().catch(() => undefined);
									if (appendFailed)
										throw new WorkflowExecutionAborted(
											"workflow journal append failed",
										);
									requireOpen(scope);
									attemptScope = {
										index,
										parent: scope,
										active: true,
										pending: 0,
										commands: treeStep.children,
										cursor: 0,
									};
									return runInScope(attemptScope, fn);
								},
								opts ?? {},
							),
						);
						requireOpen(scope);
						const result = captureWorkflowResult(value, name);
						await appendEvent("run.StepCompleted", { name, index, result });
						treeStep.active = false;
						treeStep.terminal = {
							kind: "completed",
							result: result === undefined ? undefined : cloneAsJson(result),
						};
						return result;
					} catch (error) {
						if (error instanceof WorkflowFailure && !appendFailed) {
							if (attemptScope) assertScopeConsumed(attemptScope);
							await appendEvent("run.StepFailed", {
								name,
								index,
								message: error.message,
							});
							treeStep.active = false;
							treeStep.terminal = { kind: "failed", message: error.message };
						}
						throw error;
					}
				});
			},
			async sleep(durationMs, sleepOptions) {
				return command(async (scope) => {
					const delayMs = Object.is(durationMs, -0) ? 0 : durationMs;
					if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
						abortHistory(
							`invalid run.SleepScheduled for ${runId}: delay must be a nonnegative safe integer`,
						);
					}
					const label = sleepOptions?.label;
					if (label !== undefined && !isJsonString(label)) {
						abortHistory(`invalid run.SleepScheduled for ${runId}`);
					}
					const parentStepIndex = scope.index;
					const { command: treeSleep, recorded } = nextTreeSleep(
						scope,
						delayMs,
						label,
					);
					if (treeSleep.completed) return;
					const index = treeSleep.index;
					const deadlineMs = treeSleep.deadlineMs;
					if (!recorded) {
						const data: JsonBag = {
							delayMs,
							index,
							parentStepIndex,
							scheduledAtMs: deadlineMs - delayMs,
							deadlineMs,
						};
						if (label !== undefined) data.label = label;
						await appendEvent("run.SleepScheduled", data);
					}
					let completedAtMs: number;
					requireOpen(scope);
					for (;;) {
						const current = nowMs();
						const remaining = deadlineMs - current;
						if (remaining <= 0) {
							completedAtMs = current;
							break;
						}
						await wait(Math.min(remaining, 2_147_483_647));
						requireOpen(scope);
					}
					await appendEvent("run.SleepCompleted", { index, completedAtMs });
					treeSleep.completed = true;
				});
			},
			async emit(type, data) {
				return command(async (scope) => {
					if (type.startsWith("run.")) {
						throw new TypeError(
							"workflow event type uses the reserved run. namespace",
						);
					}
					let snapshot: JsonValue;
					try {
						snapshot = cloneAsJson(data ?? null);
					} catch (error) {
						return poison(error);
					}
					const event = nextTreeEmit(scope, type, snapshot);
					if (event.seq !== undefined) return event.seq;
					const seq = await appendEvent(type, snapshot, {
						workflowEmit: {
							index: event.index,
							parentStepIndex: scope.index,
							nullPayload: snapshot === null,
						},
					});
					event.seq = seq;
					return seq;
				});
			},
			now: () => {
				assertHealthy();
				return deterministic.now();
			},
			random: (label) => {
				assertHealthy();
				return deterministic.random(label);
			},
			token(request) {
				assertHealthy();
				return tokenBroker(request);
			},
			...(actorHost
				? {
						actor(ref: { typeName: string; key: string }) {
							const host = actorHost;
							const actorKey = `${ref.typeName}/${ref.key}`;
							return {
								key: ref.key,
								async signal(message: {
									type: string;
									[key: string]: JsonValue;
								}) {
									assertHealthy();
									const lease = host.acquire(actorKey, {
										holderId: `${runId}:signal`,
									});
									const state = host.state(actorKey, {
										initialState: {},
										fold: (current) => current,
									});
									const appended = state.append(lease, message);
									lease.release();
									return appended.seq;
								},
								async state<S = JsonValue>() {
									assertHealthy();
									return host
										.state<S>(actorKey, {
											// SAFETY: assertion to `, ` is required at this boundary.
											initialState: {} as S,
											fold: (current) => current,
										})
										.read().state;
								},
							};
						},
					}
				: undefined),
			async tool(name, input, toolOptions) {
				return effects.step(
					`tool:${name}`,
					() => {
						const impl = def.tools[name];
						if (!impl) {
							throw new WorkflowFailure(`tool ${name} is not registered`, {
								step: `tool:${name}`,
							});
						}
						return impl(cloneAsJson(input));
					},
					toolOptions,
				);
			},
		};

		const base = createRuntimeContext({
			capabilities: def.capabilities,
			effects,
		});
		const ctx: WorkflowContext = Object.freeze({
			...base,
			runId,
			seed: runSeed,
		});

		try {
			const value = await runInScope(rootScope, () => def.run(ctx, args));
			assertHealthy();
			const result = captureWorkflowResult(value);
			await appendEvent("run.Completed", { result });
			lease.executionId = undefined;
			return { runId, status: "completed", result, error: undefined };
		} catch (error) {
			if (appendFailed) {
				await releaseClaim();
				throw appendFailure;
			}
			if (error instanceof WorkflowFailure) {
				assertScopeConsumed(rootScope);
				const failureData: JsonBag = {
					message: error.message,
				};
				const failure: NonNullable<WorkflowRunHandle<R>["error"]> = {
					code: error.code,
					message: error.message,
				};
				if (error.step !== undefined) {
					failureData.step = error.step;
					failure.step = error.step;
				}
				await appendEvent("run.Failed", failureData);
				lease.executionId = undefined;
				return {
					runId,
					status: "failed",
					result: undefined,
					error: failure,
				};
			}
			await releaseClaim();
			throw error;
		}
	}

	return {
		store,
		async start(def, args, startOptions) {
			const runId = startOptions?.runId ?? workflowRunId(`run-${randomUUID()}`);
			const lease = claimWorkflowExecution(store, runId);
			try {
				const definition = captureWorkflowDefinition(def);
				const input = captureWorkflowInput(args);
				const streamId = `run/${runId}`;
				const claim = newClaim();
				lease.executionId = claim.executionId;
				const started = nextEnvelope(
					streamId,
					1,
					"run.Started",
					cloneAsJson({
						seed,
						args: input,
						workflowName: definition.name,
						claim,
					}),
				);
				await recordEffect(store, started, 0);
				return await execute(definition, runId, input, lease);
			} finally {
				lease.finished = true;
				lease.releaseIfDrained();
			}
		},
		async resume(def, runId, args) {
			const lease = claimWorkflowExecution(store, runId);
			try {
				const definition = captureWorkflowDefinition(def);
				const input = captureWorkflowInput(args);
				return await execute(definition, runId, input, lease);
			} finally {
				lease.finished = true;
				lease.releaseIfDrained();
			}
		},
		async inspect(runId) {
			const { journal, started, tree } = await readRun(runId);
			const { workflowName, args } = started;
			const last = journal.at(-1)?.type;
			if (last === "run.Completed")
				return { state: "completed", workflowName, args };
			if (last === "run.Failed") return { state: "failed", workflowName, args };
			if (ACTIVE_WORKFLOW_RUNS.get(store)?.has(runId))
				return {
					state: "claimed",
					leaseUntilMs: tree.claim?.leaseUntilMs ?? newClaim().leaseUntilMs,
					workflowName,
					args,
				};
			return { ...interruptedState(tree), workflowName, args };
		},
		async settle(runId, stepIndex, outcome) {
			const lease = claimWorkflowExecution(store, runId);
			try {
				const { streamId, journal, tree } = await readRun(runId);
				const run = interruptedState(tree);
				if (run.state === "claimed")
					throw new WorkflowRunClaimed(runId, run.leaseUntilMs);
				const step = tree.steps.get(stepIndex);
				if (!step?.active || !step.inDoubt)
					throw new Error(
						`workflow step ${stepIndex} is not in doubt for ${runId}`,
					);
				const { index, name } = step;
				let type = "run.StepRepeatAllowed";
				let data: JsonBag = { index };
				if (outcome.kind === "completed") {
					type = "run.StepCompleted";
					data = {
						name,
						index,
						settled: true,
					};
					const result = captureWorkflowResult(outcome.result, name);
					if (result !== undefined) data.result = result;
				} else if (outcome.kind === "failed") {
					type = "run.StepFailed";
					data = { name, index, message: outcome.message, settled: true };
				}
				const settled = nextEnvelope(
					streamId,
					journal.length + 1,
					type,
					cloneAsJson(data),
				);
				readReplayCommandTree([...journal, settled], runId);
				await recordEffect(store, settled, journal.length);
			} finally {
				lease.finished = true;
				lease.releaseIfDrained();
			}
		},
		async journal(runId) {
			const streamId = `run/${runId}`;
			const events = captureJournalStream(
				await store.readStream(streamId),
				streamId,
			);
			return events.map((event) => ({
				type: event.type,
				data: cloneAsJson(event.data),
			}));
		},
		toReplayDefinition(def) {
			const definition = captureWorkflowDefinition(def);
			return {
				name: definition.name,
				initialState: () => null,
				execute: async (rctx, _state, args) => {
					const replayCtx = createRuntimeContext({
						capabilities: definition.capabilities,
						effects: {
							step: <T>(name: string, fn: () => Promise<T> | T) =>
								rctx.step<T>(name, fn),
							sleep: async (durationMs: number) => {
								await rctx.sleep(durationMs);
							},
							emit: (type, data) =>
								rctx.emit?.(type, data) ?? Promise.resolve(0),
							now: () => rctx.now(),
							random: (label) => rctx.random(label),
							token: tokenBroker,
							async tool(name, input) {
								return rctx.step(`tool:${name}`, () => {
									const impl = definition.tools[name];
									if (!impl) {
										throw new Error(`tool ${name} is not registered`);
									}
									return impl(cloneAsJson(input));
								});
							},
						},
					});
					const ctx: WorkflowContext = Object.freeze({
						...replayCtx,
						runId: rctx.runId,
						seed: rctx.seed,
					});
					return definition.run(ctx, args);
				},
			};
		},
	};
}
