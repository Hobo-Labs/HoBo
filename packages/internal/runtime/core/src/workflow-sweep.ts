import type {
	DurableEventStore,
	EventPosition,
	ReadAllOptions,
} from "@hobo/core";
import type { InterruptedStep } from "./errors.js";
import type { JsonValue } from "./json.js";
import type { WorkflowDefinition, WorkflowEngine } from "./workflow.js";
import { type WorkflowRunId, workflowRunId } from "./workflow-identity.js";

const RUN_STREAM_PREFIX = "run/";
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_WAKES_PER_SWEEP = 100;

export interface WorkflowRunIndex {
	unfinished(): Promise<readonly WorkflowRunId[]>;
	finish(runId: WorkflowRunId): void;
}

export function createEventStoreRunIndex(
	store: Pick<DurableEventStore, "readAll">,
	scope: { readonly tenant: string },
): WorkflowRunIndex {
	const open = new Set<WorkflowRunId>();
	const positions = new Map<string, EventPosition>();

	async function visitNew(
		type: string,
		visit: (runId: WorkflowRunId) => void,
	): Promise<void> {
		for (;;) {
			const before = positions.get(type);
			const everything: ReadAllOptions = {
				filter: { type },
				tenant: scope.tenant,
			};
			const page =
				before === undefined ? everything : { ...everything, after: before };
			for await (const { event, position } of store.readAll(page)) {
				positions.set(type, position);
				if (event.streamId.startsWith(RUN_STREAM_PREFIX))
					visit(workflowRunId(event.streamId.slice(RUN_STREAM_PREFIX.length)));
			}
			if (positions.get(type) === before) return;
		}
	}

	return {
		async unfinished() {
			await visitNew("run.Started", (runId) => open.add(runId));
			await visitNew("run.Completed", (runId) => open.delete(runId));
			await visitNew("run.Failed", (runId) => open.delete(runId));
			return [...open];
		},
		finish(runId) {
			open.delete(runId);
		},
	};
}

export type WorkflowSweepEvent =
	| { readonly kind: "woken"; readonly runId: WorkflowRunId }
	| {
			readonly kind: "in-doubt";
			readonly runId: WorkflowRunId;
			readonly steps: readonly InterruptedStep[];
	  }
	| {
			readonly kind: "unregistered";
			readonly runId: WorkflowRunId;
			readonly workflowName: string;
	  }
	| {
			readonly kind: "failed";
			readonly runId: WorkflowRunId | undefined;
			readonly error: Error;
	  };

export interface WorkflowSweeperOptions {
	readonly engine: WorkflowEngine;
	readonly runs: WorkflowRunIndex;
	readonly definitions: Iterable<WorkflowDefinition<JsonValue, unknown>>;
	readonly wakesPerSweep?: number;
	onEvent(event: WorkflowSweepEvent): void;
}

export interface WorkflowSweeper {
	sweep(): Promise<void>;
	start(intervalMs: number): () => Promise<void>;
}

export function createWorkflowSweeper(
	options: WorkflowSweeperOptions,
): WorkflowSweeper {
	const { engine, runs } = options;
	const wakesPerSweep = options.wakesPerSweep ?? DEFAULT_WAKES_PER_SWEEP;
	if (!Number.isSafeInteger(wakesPerSweep) || wakesPerSweep < 1)
		throw new TypeError("workflow wakes per sweep must be a positive integer");
	const definitions = new Map<string, WorkflowDefinition<JsonValue, unknown>>(
		[...options.definitions].map((definition) => [definition.name, definition]),
	);
	const active = new Set<WorkflowRunId>();
	const attempts = new Map<WorkflowRunId, number>();
	const blocked = new Map<WorkflowRunId, string>();
	let sweeping: Promise<void> | undefined;

	function notify(event: WorkflowSweepEvent): void {
		try {
			options.onEvent(event);
		} catch (error) {
			process.emitWarning(
				`workflow sweep observer failed on ${event.kind}: ${String(error)}`,
			);
		}
	}

	function forget(runId: WorkflowRunId): void {
		runs.finish(runId);
		attempts.delete(runId);
		blocked.delete(runId);
	}

	function fail(runId: WorkflowRunId | undefined, cause: unknown): void {
		const error = cause instanceof Error ? cause : new Error(String(cause));
		notify({ kind: "failed", runId, error });
	}

	function block(
		event: Extract<WorkflowSweepEvent, { kind: "in-doubt" | "unregistered" }>,
	): void {
		const reason = JSON.stringify(event);
		if (blocked.get(event.runId) === reason) return;
		blocked.set(event.runId, reason);
		notify(event);
	}

	async function resume(
		definition: WorkflowDefinition<JsonValue, unknown>,
		runId: WorkflowRunId,
		args: JsonValue,
	): Promise<void> {
		try {
			await engine.resume(definition, runId, args);
			forget(runId);
		} catch (error) {
			const { state } = await engine.inspect(runId);
			if (state === "completed" || state === "failed") forget(runId);
			else if (state !== "claimed") throw error;
		}
	}

	async function visit(runId: WorkflowRunId): Promise<boolean> {
		const run = await engine.inspect(runId);
		if (run.state === "completed" || run.state === "failed") {
			forget(runId);
			return false;
		}
		if (run.state === "in-doubt") {
			block({ kind: "in-doubt", runId, steps: run.steps });
			return false;
		}
		if (run.state !== "stopped") {
			blocked.delete(runId);
			return false;
		}
		const { workflowName, args } = run;
		const definition = definitions.get(workflowName);
		if (!definition) {
			block({ kind: "unregistered", runId, workflowName });
			return false;
		}
		blocked.delete(runId);
		attempts.set(runId, (attempts.get(runId) ?? 0) + 1);
		active.add(runId);
		notify({ kind: "woken", runId });
		void resume(definition, runId, args)
			.catch((error) => fail(runId, error))
			.finally(() => active.delete(runId));
		return true;
	}

	async function sweepOnce(): Promise<void> {
		const waiting = (await runs.unfinished())
			.filter((runId) => !active.has(runId))
			.sort((a, b) => (attempts.get(a) ?? 0) - (attempts.get(b) ?? 0));
		let wakes = 0;
		for (const runId of waiting) {
			if (wakes === wakesPerSweep) return;
			try {
				if (await visit(runId)) wakes += 1;
			} catch (error) {
				fail(runId, error);
			}
		}
	}

	function sweep(): Promise<void> {
		sweeping ??= sweepOnce().finally(() => {
			sweeping = undefined;
		});
		return sweeping;
	}

	return {
		sweep,
		start(intervalMs) {
			if (
				!Number.isSafeInteger(intervalMs) ||
				intervalMs < 1 ||
				intervalMs > MAX_TIMER_MS
			)
				throw new TypeError(
					"workflow sweep interval must be 1 to 2147483647 milliseconds",
				);
			const tick = () => void sweep().catch((error) => fail(undefined, error));
			const timer = setInterval(tick, intervalMs);
			timer.unref();
			tick();
			return async () => {
				clearInterval(timer);
				await sweeping?.catch(() => undefined);
			};
		},
	};
}
