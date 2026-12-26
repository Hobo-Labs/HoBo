import { clone, create } from "@bufbuild/protobuf";
import type { EventEnvelope, JsonObject, JsonValue } from "@hobo/core";
import { createSagaStepEmittedEvent } from "@hobo/data-events";
import {
	type HookRecord,
	type ReasonRecord,
	type TaskArgumentRecord,
	TaskArgumentRecordSchema,
	type TaskCallRecord,
	TaskCallRecordSchema,
	type TaskDefinitionRecord,
	TaskInputType,
	type TaskStepRecord,
	TaskStepRecordSchema,
	TaskStepState,
	type TaskValueRecord,
} from "../_generated/cd_pb.js";
import { checkTaskStepRecord } from "../_generated/cue/unnamed/parse.js";
import {
	body,
	canonicalJson,
	decode,
	isJsonObject,
	isText,
	msOf,
	sha256Hex,
} from "./journal.js";
import { reason } from "./reasons.js";

const TASK_STEP = "|task:";

const INPUT_CASE = {
	[TaskInputType.TEXT]: "text",
	[TaskInputType.INTEGER]: "integer",
	[TaskInputType.FLAG]: "flag",
	[TaskInputType.UNSPECIFIED]: undefined,
} as const satisfies Record<TaskInputType, TaskValueRecord["value"]["case"]>;

export type TaskSteps = ReadonlyMap<string, TaskStepRecord>;

export type TaskJournal = Readonly<{
	tasks: Map<string, TaskStepRecord>;
	unreadableTasks: Set<string>;
}>;

export type TaskPlan = Readonly<{
	call: TaskCallRecord;
	compensation: TaskCallRecord | undefined;
}>;

function argumentProblems(
	task: TaskDefinitionRecord,
	given: readonly TaskArgumentRecord[],
): string[] {
	const seen = new Set<string>();
	const problems: string[] = [];
	for (const { name, value } of given) {
		const input = task.inputs.find((declared) => declared.name === name);
		if (seen.has(name)) problems.push(`input ${name} is given twice`);
		else if (!input) problems.push(`input ${name} is not declared`);
		else if (value?.value.case !== INPUT_CASE[input.type])
			problems.push(`input ${name} is not ${TaskInputType[input.type]}`);
		seen.add(name);
	}
	for (const input of task.inputs)
		if (!seen.has(input.name) && !input.defaultValue)
			problems.push(`input ${input.name} has no value`);
	return problems;
}

export function taskProblems(
	tasks: readonly TaskDefinitionRecord[],
): readonly string[] {
	const problems: string[] = [];
	if (new Set(tasks.map(({ name }) => name)).size < tasks.length)
		problems.push("task names repeat");
	for (const task of tasks) {
		if (new Set(task.inputs.map(({ name }) => name)).size < task.inputs.length)
			problems.push(`task ${task.name} declares an input twice`);
		if (task.compensation === "") continue;
		const undo = tasks.find(({ name }) => name === task.compensation);
		if (!undo || undo === task) {
			problems.push(
				`task ${task.name} is compensated by ${task.compensation}, which is not another task`,
			);
			continue;
		}
		for (const input of undo.inputs) {
			const source = task.inputs.find(({ name }) => name === input.name);
			if (source ? source.type !== input.type : !input.defaultValue)
				problems.push(
					`compensation ${undo.name} needs input ${input.name}, which task ${task.name} does not declare with that type`,
				);
		}
	}
	return problems;
}

export function hookProblems(
	hook: HookRecord,
	tasks: readonly TaskDefinitionRecord[],
): readonly string[] {
	const task = tasks.find(({ name }) => name === hook.task);
	return task
		? argumentProblems(task, hook.inputs).map(
				(problem) => `task ${task.name}: ${problem}`,
			)
		: [`task ${hook.task} is not defined`];
}

function callOf(
	task: TaskDefinitionRecord,
	given: readonly TaskArgumentRecord[],
): TaskCallRecord {
	return create(TaskCallRecordSchema, {
		task: task.name,
		kind: task.kind,
		ref: task.ref,
		inputs: task.inputs.flatMap(({ name, defaultValue }) => {
			const value =
				given.find((argument) => argument.name === name)?.value ?? defaultValue;
			return value ? [create(TaskArgumentRecordSchema, { name, value })] : [];
		}),
		maxAttempts: Math.max(1, task.maxAttempts),
		retryDelayMs: task.retryDelayMs,
		waitDeadlineMs: task.waitDeadlineMs,
	});
}

export function planTask(
	hook: HookRecord,
	tasks: readonly TaskDefinitionRecord[],
): TaskPlan | undefined {
	const task = tasks.find(({ name }) => name === hook.task);
	if (!task || argumentProblems(task, hook.inputs).length > 0) return undefined;
	const call = callOf(task, hook.inputs);
	const undo = tasks.find(({ name }) => name === task.compensation);
	if (task.compensation !== "" && !undo) return undefined;
	return { call, compensation: undo && callOf(undo, call.inputs) };
}

export function taskInputs(call: TaskCallRecord): JsonObject {
	return Object.fromEntries(
		call.inputs.flatMap(({ name, value }): [string, JsonValue][] =>
			value?.value.case === undefined
				? []
				: [
						[
							name,
							value.value.case === "integer"
								? value.value.value.toString()
								: value.value.value,
						],
					],
		),
	);
}

export function compensationKey(key: string): string {
	return sha256Hex(canonicalJson({ compensates: key }));
}

export function taskStepFact(
	sagaId: string,
	campId: string,
	step: TaskStepRecord,
) {
	return {
		data: createSagaStepEmittedEvent({
			sagaId,
			step: `${campId}${TASK_STEP}${step.key}`,
			emittedType: `${TaskStepState[step.state]} ${step.attempt}`,
		}).data,
		meta: { taskStep: body(TaskStepRecordSchema, step) },
		idempotencyKey: `task:${step.key}:${TaskStepState[step.state]}:${step.attempt}`,
	};
}

export type RecordedTaskStep = Readonly<{
	campId: string;
	key: string;
	step: TaskStepRecord | undefined;
}>;

export function parseTaskStep(
	sagaId: string,
	{ data, meta }: Pick<EventEnvelope, "data" | "meta">,
): RecordedTaskStep | undefined {
	if (!isJsonObject(data) || data.sagaId !== sagaId || !isText(data.step))
		return undefined;
	const name = String(data.step);
	const at = name.lastIndexOf(TASK_STEP);
	if (at <= 0) return undefined;
	const key = name.slice(at + TASK_STEP.length);
	const recorded = meta?.taskStep;
	const step = checkTaskStepRecord(recorded).ok
		? decode(TaskStepRecordSchema, recorded)
		: undefined;
	return {
		campId: name.slice(0, at),
		key,
		step: step?.key === key ? step : undefined,
	};
}

export function foldTaskStep(
	{ tasks, unreadableTasks }: TaskJournal,
	{ key, step }: RecordedTaskStep,
): void {
	if (step) {
		tasks.set(key, step);
		unreadableTasks.delete(key);
	} else unreadableTasks.add(key);
}

export function stepAfter(
	step: TaskStepRecord,
	state: TaskStepState,
	change: Readonly<{ attempt?: number; retryAt?: string }> = {},
): TaskStepRecord {
	const next = clone(TaskStepRecordSchema, step);
	next.state = state;
	next.attempt = change.attempt ?? step.attempt;
	next.retryAt = change.retryAt ?? "";
	return next;
}

export function isOpen(step: TaskStepRecord): boolean {
	return (
		step.state === TaskStepState.STARTED ||
		step.state === TaskStepState.RETRYING
	);
}

export function deadlineOf(step: TaskStepRecord): number {
	return msOf(step.deadlineAt) ?? 0;
}

export function owedCompensations(steps: TaskSteps): TaskStepRecord[] {
	return [...steps.values()]
		.filter(
			(step) =>
				step.compensates === "" &&
				step.compensation !== undefined &&
				(step.state === TaskStepState.SUCCEEDED ||
					step.state === TaskStepState.UNKNOWN ||
					step.state === TaskStepState.STARTED) &&
				steps.get(compensationKey(step.key))?.state !== TaskStepState.SUCCEEDED,
		)
		.reverse();
}

export function openTasks(steps: TaskSteps): TaskStepRecord[] {
	return [...steps.values()].filter(
		(step) => step.compensates === "" && isOpen(step),
	);
}

export const TASK_REASON = Object.freeze({
	undefinedTask: "task-undefined",
	failed: "task-failed",
	outcomeUnknown: "task-outcome-unknown",
	compensationFailed: "task-compensation-failed",
	compensationWithheld: "task-compensation-withheld",
} as const);

export function settledReason(
	step: TaskStepRecord,
	campId: string,
): ReasonRecord {
	const { task } = step.call ?? { task: "" };
	return step.state === TaskStepState.UNKNOWN
		? reason(
				TASK_REASON.outcomeUnknown,
				`Task ${task} reached its deadline ${step.deadlineAt} with no known outcome.`,
				`Look up operation ${step.key} in the executor's own record before running the task again.`,
				campId,
			)
		: reason(
				TASK_REASON.failed,
				`Task ${task} failed on attempt ${step.attempt} of ${step.call?.maxAttempts ?? 0}.`,
				`Read the executor's report for operation ${step.key}, fix the cause and promote again.`,
				campId,
			);
}

export function withheldReasons(
	steps: readonly TaskStepRecord[],
	campId: string,
	why: string,
): ReasonRecord[] {
	return steps.map((step) =>
		reason(
			TASK_REASON.compensationWithheld,
			`Task ${step.call?.task} was not compensated: ${why}.`,
			`Run ${step.compensation?.task} by hand for operation ${step.key} once the Camp is safe to change.`,
			campId,
		),
	);
}

export function tasksUsedBy(
	node: Readonly<{ hooks: readonly HookRecord[] }> | undefined,
	tasks: readonly TaskDefinitionRecord[],
): TaskDefinitionRecord[] {
	const named = new Set(node?.hooks.map(({ task }) => task));
	const used = tasks.filter(({ name }) => named.has(name));
	const undo = new Set(used.map(({ compensation }) => compensation));
	return tasks.filter(({ name }) => named.has(name) || undo.has(name));
}

export function unknownWithoutUndo(
	steps: TaskSteps,
	campId: string,
): ReasonRecord[] {
	return [...steps.values()]
		.filter(
			(step) =>
				step.compensates === "" &&
				step.compensation === undefined &&
				step.state === TaskStepState.UNKNOWN,
		)
		.map((step) => settledReason(step, campId));
}
