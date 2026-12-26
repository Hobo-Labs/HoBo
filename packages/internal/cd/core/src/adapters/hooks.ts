import { create } from "@bufbuild/protobuf";
import type {
	DurableEventStore,
	HttpTransport,
	JsonObject,
	JsonValue,
} from "@hobo/core";
import { createSagaStepEmittedEvent } from "@hobo/data-events";
import {
	HookKind,
	HookPoint,
	type HookRecord,
	HookRecordSchema,
	type ReasonRecord,
	type TaskCallRecord,
	type TaskDefinitionRecord,
	type TaskStepRecord,
	TaskStepRecordSchema,
	TaskStepState,
} from "../_generated/cd_pb.js";
import { CD_DEFAULTS, CD_STREAMS } from "../events.js";
import type {
	ActionExecutor,
	ActionSubject,
	CdContext,
	NotificationPort,
	Refusal,
	RunbookExecutor,
	TelemetrySink,
	VerifyPort,
} from "../ports.js";
import { ActionUnansweredError } from "../ports.js";
import {
	appendOnce,
	body,
	canonicalJson,
	emitMetric,
	iso,
	isText,
	msOf,
	readStream,
	sha256Hex,
	toJsonValue,
} from "../promotion/journal.js";
import {
	ACTION_UNANSWERED,
	PROMOTION_METRIC,
	reason,
} from "../promotion/reasons.js";
import { SAGA_FACT, sagaIdOf } from "../promotion/state.js";
import {
	compensationKey,
	deadlineOf,
	foldTaskStep,
	isOpen,
	openTasks,
	owedCompensations,
	parseTaskStep,
	planTask,
	settledReason,
	stepAfter,
	TASK_REASON,
	type TaskJournal,
	type TaskSteps,
	taskStepFact,
	withheldReasons,
} from "../promotion/tasks.js";

export type HookSubject = ActionSubject;

type HookScope = Readonly<{
	subject: HookSubject;
	fence?: () => Promise<void>;
	mayStart?: () => Promise<void>;
}>;

export type HookOutcome =
	| Readonly<{ ok: true; value: number }>
	| (Refusal & Readonly<{ waitUntilMs?: number }>);

type Driven =
	| Readonly<{ step: TaskStepRecord; reasons: readonly ReasonRecord[] }>
	| Readonly<{ waitUntilMs: number }>;

function waiting(waitUntilMs: number): HookOutcome {
	return { ok: false, reasons: [], waitUntilMs };
}

export interface HookRunner {
	run(
		input: HookScope &
			Readonly<{
				hooks: readonly HookRecord[];
				tasks?: readonly TaskDefinitionRecord[];
				point: HookPoint;
			}>,
		ctx: CdContext,
	): Promise<HookOutcome>;
	settle(
		input: HookScope,
		ctx: CdContext,
	): Promise<
		Readonly<{ steps: TaskSteps }> | Readonly<{ waitUntilMs: number }>
	>;
	compensate(input: HookScope, ctx: CdContext): Promise<HookOutcome>;
}

const POLL_BASE_MS = 1_000;
const POLL_MAX_MS = CD_DEFAULTS.leaseTtlMs;

export const HOOK_REASON = Object.freeze({
	runbookFailed: "hook-runbook-failed",
	suiteFailed: "hook-suite-failed",
	notifyFailed: "hook-notify-failed",
	unknownKind: "hook-kind-unknown",
} as const);

const POINT_NAME: ReadonlyMap<HookPoint, string> = new Map([
	[HookPoint.BEFORE_APPLY, "before-apply"],
	[HookPoint.AFTER_CONVERGED, "after-converged"],
	[HookPoint.AFTER_QUALIFIED, "after-qualified"],
	[HookPoint.ON_FAILURE, "on-failure"],
]);

export function hookPointName(point: HookPoint): string {
	return POINT_NAME.get(point) ?? "unspecified";
}

const FORWARDED_REASON_CODES: ReadonlySet<string> = new Set([
	...Object.values(HOOK_REASON),
	"compose-action-unconfigured",
	"action-failed",
	...Object.values(ACTION_UNANSWERED),
	"compose-runbook-unconfigured",
	"compose-suite-unconfigured",
]);

function forwardedCodes(
	reasons: readonly ReasonRecord[],
	point: HookPoint,
	subject: HookSubject,
): ReasonRecord[] {
	return reasons.flatMap((forwarded) =>
		FORWARDED_REASON_CODES.has(forwarded.code)
			? [
					reason(
						forwarded.code,
						`A hook reported ${forwarded.code} at ${hookPointName(point)}.`,
						"Inspect the hook's own report for the cause.",
						subject.campId,
					),
				]
			: [],
	);
}

export function createHookRunner(
	d: Readonly<{
		store: DurableEventStore;
		actions: ActionExecutor;
		runbooks: RunbookExecutor;
		suites: VerifyPort;
		notify: NotificationPort;
		telemetry: TelemetrySink;
	}>,
): HookRunner {
	const polls = new Map<string, number>();

	async function append(
		{ subject, fence }: HookScope,
		event: Readonly<{
			data: JsonValue;
			idempotencyKey: string;
			meta?: JsonObject;
		}>,
		ctx: CdContext,
	) {
		return appendOnce({
			store: d.store,
			streamId: CD_STREAMS.promotion(subject.promotionId),
			type: SAGA_FACT.stepEmitted,
			tenant: ctx.tenant,
			actor: ctx.principal,
			...event,
			...(fence && { fence }),
		});
	}

	async function record(
		scope: HookScope,
		step: TaskStepRecord,
		ctx: CdContext,
	): Promise<TaskStepRecord> {
		const sagaId = sagaIdOf(scope.subject.promotionId);
		const fact = taskStepFact(sagaId, scope.subject.campId, step);
		const event = await append(
			scope,
			{ ...fact, data: toJsonValue(fact.data) },
			ctx,
		);
		const recorded = event && parseTaskStep(sagaId, event)?.step;
		if (!recorded) throw new Error(`cannot record task step ${step.key}`);
		return recorded;
	}

	async function history({ subject }: HookScope, ctx: CdContext) {
		const receipts = new Set<string>();
		const journal: TaskJournal = {
			tasks: new Map(),
			unreadableTasks: new Set(),
		};
		const sagaId = sagaIdOf(subject.promotionId);
		for (const event of await readStream(
			d.store,
			CD_STREAMS.promotion(subject.promotionId),
		)) {
			if (event.tenant !== ctx.tenant || event.type !== SAGA_FACT.stepEmitted)
				continue;
			const key = event.meta?.idempotencyKey;
			if (isText(key)) receipts.add(key);
			const task = parseTaskStep(sagaId, event);
			if (task?.campId !== subject.campId) continue;
			foldTaskStep(journal, task);
		}
		return {
			receipts,
			steps: journal.tasks,
			unreadable: [...journal.unreadableTasks],
		};
	}

	async function execute(
		call: TaskCallRecord,
		step: TaskStepRecord,
		subject: HookSubject,
		ctx: CdContext,
	): Promise<"succeeded" | "running" | readonly ReasonRecord[]> {
		switch (call.kind) {
			case HookKind.ACTION: {
				const ran = await d.actions.execute(
					{
						action: call.ref,
						idempotencyKey: step.key,
						attempt: step.attempt,
						inputs: call.inputs,
						subject,
						deadlineAtMs: deadlineOf(step),
						...(step.compensates !== "" && { compensates: step.compensates }),
					},
					ctx,
				);
				return ran.ok ? ran.value.status : ran.reasons;
			}
			case HookKind.RUNBOOK: {
				const ran = await d.runbooks.run(
					{
						path: call.ref,
						args: {
							...subject,
							point: hookPointName(step.point),
							idempotencyKey: step.key,
							attempt: step.attempt,
						},
					},
					ctx,
				);
				return ran.ok ? "succeeded" : ran.reasons;
			}
			default: {
				const ran = await d.suites.run(
					{
						suite: call.ref,
						campId: subject.campId,
						buildId: subject.buildId,
						idempotencyKey:
							step.attempt === 1
								? step.key
								: sha256Hex(
										canonicalJson({ step: step.key, attempt: step.attempt }),
									),
					},
					ctx,
				);
				return ran.ok ? "succeeded" : ran.reasons;
			}
		}
	}

	async function drive(
		scope: HookScope,
		first: TaskStepRecord,
		ctx: CdContext,
		attempts = first.call?.maxAttempts ?? 1,
	): Promise<Driven> {
		const { subject } = scope;
		const { call } = first;
		if (!call) throw new Error(`task step ${first.key} has no call`);
		const settle = async (
			state: TaskStepState,
			detail: readonly ReasonRecord[] = [],
		) => {
			step = await record(scope, stepAfter(step, state), ctx);
			polls.delete(step.key);
			emitMetric(d.telemetry, {
				name: PROMOTION_METRIC.hookRun,
				atMs: ctx.now(),
				attributes: {
					kind: HookKind[call.kind] ?? "UNSPECIFIED",
					point: hookPointName(step.point),
					outcome: (TaskStepState[state] ?? "").toLowerCase(),
				},
			});
			return {
				step,
				reasons:
					state === TaskStepState.SUCCEEDED
						? []
						: [
								settledReason(step, subject.campId),
								...forwardedCodes(detail, step.point, subject),
							],
			};
		};
		let step = first;
		while (isOpen(step)) {
			if (step.state === TaskStepState.RETRYING) {
				if (step.attempt >= attempts || ctx.now() >= deadlineOf(step))
					return settle(TaskStepState.FAILED);
				const retryAtMs = msOf(step.retryAt) ?? 0;
				if (ctx.now() < retryAtMs) return { waitUntilMs: retryAtMs };
				step = await record(
					scope,
					stepAfter(step, TaskStepState.STARTED, { attempt: step.attempt + 1 }),
					ctx,
				);
			}
			const expired = ctx.now() >= deadlineOf(step);
			if (expired && call.kind !== HookKind.ACTION)
				return settle(TaskStepState.UNKNOWN);
			await scope.fence?.();
			let unanswered: readonly ReasonRecord[] = [];
			const result = await execute(call, step, subject, ctx).catch((error) => {
				if (error instanceof ActionUnansweredError) unanswered = [error.reason];
				return "running" as const;
			});
			if (result === "succeeded") return settle(TaskStepState.SUCCEEDED);
			if (result === "running") {
				if (expired) return settle(TaskStepState.UNKNOWN, unanswered);
				const polled = polls.get(step.key) ?? 0;
				polls.set(step.key, polled + 1);
				return {
					waitUntilMs: Math.min(
						deadlineOf(step),
						ctx.now() +
							Math.min(POLL_MAX_MS, POLL_BASE_MS * 2 ** Math.min(polled, 10)),
					),
				};
			}
			polls.delete(step.key);
			const retryAtMs = ctx.now() + Number(call.retryDelayMs);
			if (step.attempt >= attempts || retryAtMs >= deadlineOf(step))
				return settle(TaskStepState.FAILED, result);
			step = await record(
				scope,
				stepAfter(step, TaskStepState.RETRYING, { retryAt: iso(retryAtMs) }),
				ctx,
			);
		}
		return {
			step,
			reasons:
				step.state === TaskStepState.SUCCEEDED
					? []
					: [settledReason(step, subject.campId)],
		};
	}

	function start(
		scope: HookScope,
		input: Readonly<{
			key: string;
			point: HookPoint;
			call: TaskCallRecord;
			compensation?: TaskCallRecord | undefined;
			compensates?: string;
		}>,
		ctx: CdContext,
	): Promise<TaskStepRecord> {
		const { compensation, ...rest } = input;
		return record(
			scope,
			create(TaskStepRecordSchema, {
				...rest,
				...(compensation && { compensation }),
				state: TaskStepState.STARTED,
				attempt: 1,
				deadlineAt: iso(ctx.now() + Number(input.call.waitDeadlineMs)),
			}),
			ctx,
		);
	}

	async function runOne(
		hook: HookRecord,
		point: HookPoint,
		subject: HookSubject,
		idempotencyKey: string,
		ctx: CdContext,
	): Promise<readonly ReasonRecord[] | undefined> {
		const args: JsonObject = {
			idempotencyKey,
			promotionId: subject.promotionId,
			campId: subject.campId,
			buildId: subject.buildId,
			pipeline: subject.pipeline,
			node: subject.node,
			point: hookPointName(point),
		};
		switch (hook.kind) {
			case HookKind.RUNBOOK: {
				const result = await d.runbooks.run({ path: hook.ref, args }, ctx);
				if (result.ok) return [];
				return [
					reason(
						HOOK_REASON.runbookFailed,
						`A runbook hook failed at ${hookPointName(point)}.`,
						"Fix the runbook or the condition it checks and promote again; declare a task to retry within one promotion.",
						subject.campId,
					),
					...forwardedCodes(result.reasons, point, subject),
				];
			}
			case HookKind.SUITE: {
				const result = await d.suites.run(
					{
						suite: hook.ref,
						idempotencyKey,
						campId: subject.campId,
						buildId: subject.buildId,
					},
					ctx,
				);
				if (result.ok) return [];
				return [
					reason(
						HOOK_REASON.suiteFailed,
						`A verification suite hook failed at ${hookPointName(point)}.`,
						"Inspect the suite report; promote a build that passes it.",
						subject.campId,
					),
					...forwardedCodes(result.reasons, point, subject),
				];
			}
			case HookKind.NOTIFY: {
				try {
					await d.notify.notify(
						{
							channel: hook.ref,
							subject: `${subject.promotionId}/${subject.campId}`,
							body: args,
						},
						ctx,
					);
				} catch (error) {
					emitMetric(d.telemetry, {
						name: PROMOTION_METRIC.hookRun,
						atMs: ctx.now(),
						attributes: {
							kind: "notify",
							point: hookPointName(point),
							outcome: "error",
						},
					});
					void error;
					return undefined;
				}
				return [];
			}
			default:
				return [
					reason(
						HOOK_REASON.unknownKind,
						`hook ${hook.ref} has no kind`,
						"Declare the hook as RUNBOOK, NOTIFY or SUITE, or name a task.",
						subject.campId,
					),
				];
		}
	}

	async function runInline(
		scope: HookScope,
		hook: HookRecord,
		point: HookPoint,
		idempotencyKey: string,
		ctx: CdContext,
	): Promise<readonly ReasonRecord[]> {
		const { subject } = scope;
		let failure: readonly ReasonRecord[] = [];
		try {
			const result = await runOne(hook, point, subject, idempotencyKey, ctx);
			if (!result) return [];
			failure = result;
		} catch {
			failure = [
				reason(
					hook.kind === HookKind.SUITE
						? HOOK_REASON.suiteFailed
						: HOOK_REASON.runbookFailed,
					`A hook could not run at ${hookPointName(point)}.`,
					"Fix the hook target and promote again; declare a task to retry within one promotion.",
					subject.campId,
				),
			];
		}
		if (failure.length === 0) {
			const key = `hook:${idempotencyKey}`;
			const event = await append(
				scope,
				{
					data: toJsonValue(
						createSagaStepEmittedEvent({
							sagaId: sagaIdOf(subject.promotionId),
							step: `${subject.campId}|${key}`,
							emittedType: hookPointName(point),
						}).data,
					),
					idempotencyKey: key,
				},
				ctx,
			);
			if (!event && point !== HookPoint.ON_FAILURE)
				throw new Error("Cannot record the completed promotion hook");
		}
		emitMetric(d.telemetry, {
			name: PROMOTION_METRIC.hookRun,
			atMs: ctx.now(),
			attributes: {
				kind: HookKind[hook.kind] ?? "UNSPECIFIED",
				point: hookPointName(point),
				outcome: failure.length > 0 ? "failed" : "ok",
			},
		});
		return failure;
	}

	return {
		async run({ hooks, tasks = [], point, ...scope }, ctx) {
			const { subject } = scope;
			const due = hooks.filter((hook) => hook.point === point);
			const { receipts, steps, unreadable } = await history(scope, ctx);
			if (unreadable.length > 0 && point !== HookPoint.ON_FAILURE)
				throw new Error(`task steps ${unreadable.join(", ")} are unreadable`);
			for (const step of openTasks(steps)) {
				if (step.point !== point) continue;
				const driven = await drive(scope, step, ctx);
				if ("waitUntilMs" in driven) return waiting(driven.waitUntilMs);
				if (driven.reasons.length > 0)
					return { ok: false, reasons: driven.reasons };
				steps.set(step.key, driven.step);
			}
			const failures: ReasonRecord[] = [];
			const seen = new Map<string, number>();
			for (const [index, hook] of due.entries()) {
				const identity = body(HookRecordSchema, hook);
				const same = canonicalJson(identity);
				const occurrence = seen.get(same) ?? 0;
				seen.set(same, occurrence + 1);
				const key = sha256Hex(
					canonicalJson({
						tenant: ctx.tenant,
						subject,
						...(hook.task === ""
							? { point, index, kind: hook.kind, ref: hook.ref }
							: { hook: identity, occurrence }),
					}),
				);
				let failure: readonly ReasonRecord[] = [];
				if (hook.task === "") {
					if (receipts.has(`hook:${key}`)) continue;
					await scope.mayStart?.();
					failure = await runInline(scope, hook, point, key, ctx);
				} else {
					let step = steps.get(key);
					if (!step) {
						const plan = planTask(hook, tasks);
						if (!plan)
							return {
								ok: false,
								reasons: [
									reason(
										TASK_REASON.undefinedTask,
										`Task ${hook.task} is not defined for these inputs.`,
										"Restore the task in the pipeline and promote again.",
										subject.campId,
									),
								],
							};
						await scope.mayStart?.();
						step = await start(scope, { key, point, ...plan }, ctx);
					}
					const driven = await drive(scope, step, ctx);
					if ("waitUntilMs" in driven) return waiting(driven.waitUntilMs);
					failure = driven.reasons;
				}
				if (failure.length > 0) {
					failures.push(...failure);
					if (point !== HookPoint.ON_FAILURE) break;
				}
			}
			if (point === HookPoint.ON_FAILURE || failures.length === 0)
				return { ok: true, value: due.length };
			return { ok: false, reasons: failures };
		},

		async settle(scope, ctx) {
			const { steps } = await history(scope, ctx);
			for (const step of openTasks(steps)) {
				const driven = await drive(scope, step, ctx, step.attempt);
				if ("waitUntilMs" in driven) return driven;
				steps.set(step.key, driven.step);
			}
			return { steps };
		},

		async compensate(scope, ctx) {
			const { campId } = scope.subject;
			const { steps } = await history(scope, ctx);
			const owed = owedCompensations(steps);
			let undone = 0;
			for (const [index, original] of owed.entries()) {
				const { compensation: call } = original;
				if (!call) continue;
				const key = compensationKey(original.key);
				const driven = await drive(
					scope,
					steps.get(key) ??
						(await start(
							scope,
							{
								key,
								point: original.point,
								call,
								compensates: original.key,
							},
							ctx,
						)),
					ctx,
				);
				if ("waitUntilMs" in driven) return waiting(driven.waitUntilMs);
				if (driven.reasons.length > 0)
					return {
						ok: false,
						reasons: [
							reason(
								TASK_REASON.compensationFailed,
								`Task ${original.call?.task} was not undone.`,
								"See the following reasons; later compensations were withheld.",
								campId,
							),
							...driven.reasons,
							...withheldReasons(
								owed.slice(index + 1),
								campId,
								"an earlier compensation did not finish",
							),
						],
					};
				undone += 1;
			}
			return { ok: true, value: undone };
		},
	};
}

export const NOTIFY_EVENT_TYPE =
	"dev.cdeventsx.hobo.promotion.hook.notified" as const;

export function createCloudEventsNotifier(
	d: Readonly<{
		http: HttpTransport;
		endpoint: (channel: string) => string | undefined;
		source: string;
		timeoutMs?: number;
	}>,
): NotificationPort {
	return {
		async notify(input, ctx) {
			const url = d.endpoint(input.channel);
			if (!url)
				throw new Error(`no endpoint configured for channel ${input.channel}`);
			const event = {
				specversion: "1.0",
				id: sha256Hex(
					canonicalJson({
						channel: input.channel,
						subject: input.subject,
						data: input.body,
					}),
				),
				source: d.source,
				type: NOTIFY_EVENT_TYPE,
				subject: input.subject,
				time: iso(ctx.now()),
				datacontenttype: "application/json",
				data: input.body,
			};
			const response = await d.http({
				method: "POST",
				url,
				headers: {
					"content-type": "application/cloudevents+json; charset=utf-8",
				},
				body: JSON.stringify(event),
				timeoutMs: d.timeoutMs ?? 5_000,
				maxResponseBytes: 65_536,
			});
			if (response.status < 200 || response.status >= 300)
				throw new Error(`notification endpoint answered ${response.status}`);
		},
	};
}
