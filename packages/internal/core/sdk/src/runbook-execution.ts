import { createHash } from "node:crypto";
import { evaluatePolicyPack, type PolicyPack } from "@hobo/contracts";
import type {
	EventEnvelope,
	EventStore,
	JsonObject,
	JsonValue,
	PrincipalRef,
} from "@hobo/core";
import type {
	RunbookDiagnosis as RunbookDiagnosisRecord,
	RunbookExecutionResult as RunbookExecutionRecord,
} from "./_generated/sdk_pb.js";
import type { RunbookDeclaration, RunbookFixStep } from "./runbook.js";
import { RUNBOOK_SCHEMA } from "./schema.js";

// Domain views retain the generated record field family while keeping evidence
// parsed as JSON and statuses narrowed at this execution boundary.
export type RunbookDiagnosis = Readonly<
	Pick<RunbookDiagnosisRecord, "conditions">
> & { readonly evidence: JsonValue };
export type RunbookExecutionResult = Readonly<
	Pick<RunbookExecutionRecord, "executionId" | "reason">
> & {
	readonly status: "completed" | "blocked" | "unmatched";
	readonly completedActions: readonly string[];
};
/** An action owns its actual effect and an independently observed postcondition. */
export interface RunbookAction {
	execute(args: RunbookFixStep["args"], executionId: string): Promise<void>;
	verify(
		args: RunbookFixStep["args"],
		executionId: string,
	): Promise<{ readonly satisfied: boolean; readonly evidence: JsonValue }>;
}
export interface RunbookExecutionOptions {
	readonly store: EventStore;
	readonly tenant: string;
	readonly actor: PrincipalRef;
	readonly executionId: string;
	readonly incident: { readonly alert: string; readonly severity: string };
	readonly queries: Readonly<Record<string, () => Promise<RunbookDiagnosis>>>;
	readonly actions: Readonly<Record<string, RunbookAction>>;
	readonly policyPack: PolicyPack;
	/** Verifies the exact approval in the host's authorization plane, never defaults to allow. */
	readonly authorizeApproval?: (input: {
		readonly executionId: string;
		readonly action: string;
		readonly actor: PrincipalRef;
	}) => Promise<boolean>;
}
export class RunbookExecutionError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "RunbookExecutionError";
		this.code = code;
	}
}

function severityMatches(floor: string | undefined, actual: string): boolean {
	if (floor === undefined) return true;
	const expected = /^(>=)?SEV([0-9])$/u.exec(floor);
	const received = /^SEV([0-9])$/u.exec(actual);
	if (!expected || !received)
		throw new RunbookExecutionError(
			"SDK_RUNBOOK_SEVERITY_INVALID",
			"Severity must be SEV0 through SEV9, with an optional >= floor",
		);
	// Lower severity numbers denote greater impact.
	return expected[1]
		? Number(received[1]) <= Number(expected[2])
		: received[1] === expected[2];
}
const tagOf = Object.prototype.toString;
function isString(value: JsonValue | undefined): value is string {
	return tagOf.call(value) === "[object String]";
}
function eventData(event: EventEnvelope): JsonObject {
	const json: JsonValue = JSON.parse(JSON.stringify(event.data));
	return object(json);
}
function object(value: JsonValue | undefined): JsonObject {
	if (tagOf.call(value) === "[object Object]") {
		// SAFETY: event-store JSON payloads are parsed at this event boundary.
		return value as JsonObject;
	}
	throw new RunbookExecutionError(
		"SDK_RUNBOOK_EVENT_INVALID",
		"Runbook event payload must be an object",
	);
}
function stringList(value: JsonValue | undefined): string[] {
	if (!Array.isArray(value) || value.some((entry) => !isString(entry)))
		throw new RunbookExecutionError(
			"SDK_RUNBOOK_EVENT_INVALID",
			"Expected string array in runbook projection",
		);
	// SAFETY: every array item was checked at the persisted event boundary.
	return value as string[];
}

type RunbookEvent = Readonly<{
	type:
		| "runbook.Triggered"
		| "runbook.Diagnosed"
		| "runbook.FixBlocked"
		| "runbook.RemediationStarted"
		| "runbook.RemediationCompleted"
		| "runbook.Failed"
		| "runbook.Completed";
	step?: string;
	detail: JsonObject;
}>;

type RunbookHistory = Readonly<{
	seq: number;
	trigger?: JsonObject;
	conditions: readonly string[];
	queries: readonly string[];
	started: readonly string[];
	completed: readonly string[];
	finished: boolean;
}>;

const EMPTY_RUNBOOK_HISTORY: RunbookHistory = {
	seq: 0,
	conditions: [],
	queries: [],
	started: [],
	completed: [],
	finished: false,
};

function parseRunbookEvent(event: EventEnvelope): RunbookEvent | undefined {
	if (event.type === "policy.Decided") return undefined;
	const data = eventData(event);
	const detail = object(data.detail);
	switch (event.type) {
		case "runbook.Triggered":
		case "runbook.Diagnosed":
		case "runbook.FixBlocked":
		case "runbook.RemediationStarted":
		case "runbook.RemediationCompleted":
		case "runbook.Failed":
		case "runbook.Completed":
			return {
				type: event.type,
				detail,
				...(isString(data.step) ? { step: data.step } : undefined),
			};
		default:
			return undefined;
	}
}

function foldRunbookHistory(
	history: RunbookHistory,
	envelope: EventEnvelope,
): RunbookHistory {
	const next = { ...history, seq: envelope.seq };
	const event = parseRunbookEvent(envelope);
	const steps = event?.step === undefined ? [] : [event.step];
	switch (event?.type) {
		case "runbook.Triggered":
			return { ...next, trigger: event.detail };
		case "runbook.Diagnosed":
			return {
				...next,
				conditions: [
					...history.conditions,
					...stringList(event.detail.conditions),
				],
				queries: [...history.queries, ...steps],
			};
		case "runbook.RemediationStarted":
			return { ...next, started: [...history.started, ...steps] };
		case "runbook.RemediationCompleted":
			return { ...next, completed: [...history.completed, ...steps] };
		case "runbook.Completed":
			return { ...next, finished: true };
		default:
			return next;
	}
}

/** Execute declared diagnosis and verified remediation through a replayable EventStore actor. */
export async function executeRunbook(
	declaration: RunbookDeclaration,
	options: RunbookExecutionOptions,
): Promise<RunbookExecutionResult> {
	if (
		declaration.schema !== RUNBOOK_SCHEMA ||
		options.executionId.trim() === "" ||
		options.tenant.trim() === ""
	)
		throw new RunbookExecutionError(
			"SDK_RUNBOOK_INPUT_INVALID",
			"Runbook schema, execution id and tenant are required",
		);
	const stream = `sdk-runbook:${JSON.stringify([options.tenant, options.executionId])}`;
	const digest = createHash("sha256")
		.update(JSON.stringify(declaration))
		.digest("hex");
	let history = EMPTY_RUNBOOK_HISTORY;
	for await (const event of options.store.read(stream)) {
		if (event.tenant !== options.tenant)
			throw new RunbookExecutionError(
				"SDK_RUNBOOK_TENANT_MISMATCH",
				"Execution stream belongs to another tenant",
			);
		history = foldRunbookHistory(history, event);
		if (
			history.trigger &&
			(history.trigger.digest !== digest ||
				history.trigger.alert !== options.incident.alert ||
				history.trigger.severity !== options.incident.severity)
		)
			throw new RunbookExecutionError(
				"SDK_RUNBOOK_REPLAY_MISMATCH",
				"Execution id is already bound to another runbook or incident",
			);
		if (history.finished)
			return {
				executionId: options.executionId,
				status: "completed",
				completedActions: history.completed,
				reason: "replayed-completed",
			};
	}
	let seq = history.seq;
	const diagnosed = [...history.conditions];
	const completed = [...history.completed];
	const append = async (
		type: RunbookEvent["type"],
		step: string,
		status: string,
		detail: JsonObject,
	): Promise<void> => {
		const result = await options.store.append(
			stream,
			[
				{
					type,
					data: {
						executionId: options.executionId,
						kind: "runbook",
						step,
						status,
						detail,
					},
				},
			],
			{ expectedSeq: seq, tenant: options.tenant, actor: options.actor },
		);
		seq = result.appended.at(-1)?.seq ?? seq;
	};
	if (
		options.incident.alert !== declaration.on.alert ||
		!severityMatches(declaration.on.severity, options.incident.severity)
	)
		return {
			executionId: options.executionId,
			status: "unmatched",
			completedActions: [],
			reason: "trigger-does-not-match",
		};
	if (!history.trigger)
		await append("runbook.Triggered", "trigger", "started", {
			digest,
			alert: options.incident.alert,
			severity: options.incident.severity,
		});
	for (const query of declaration.diagnose) {
		if (history.queries.includes(query)) continue;
		const read = options.queries[query];
		if (!read)
			throw new RunbookExecutionError(
				"SDK_RUNBOOK_QUERY_MISSING",
				`No read-only diagnosis implementation registered for ${query}`,
			);
		const result = await read();
		if (
			result.conditions.some(
				(condition) => !isString(condition) || condition === "",
			)
		)
			throw new RunbookExecutionError(
				"SDK_RUNBOOK_DIAGNOSIS_INVALID",
				"Diagnosis must return named conditions",
			);
		diagnosed.push(...result.conditions);
		await append("runbook.Diagnosed", query, "observed", {
			conditions: [...result.conditions],
			evidence: result.evidence,
		});
	}
	let selected = 0;
	for (const [index, fix] of declaration.fix.entries()) {
		if (!diagnosed.includes(fix.when)) continue;
		selected++;
		const key = `${declaration.name}:${index}:${fix.do}`;
		if (completed.includes(key)) continue;
		const action = options.actions[fix.do];
		if (!action)
			throw new RunbookExecutionError(
				"SDK_RUNBOOK_ACTION_MISSING",
				`No verified remediation implementation registered for ${fix.do}`,
			);
		const request = {
			subject: { kind: options.actor.kind, id: options.actor.id },
			action: fix.do,
			resource: { kind: "runbook", id: declaration.name },
			phase: "apply",
			context: { executionId: options.executionId, condition: fix.when },
		};
		const policy = evaluatePolicyPack({ request, pack: options.policyPack });
		const policyAppend = await options.store.append(
			stream,
			[
				{
					type: "policy.Decided",
					data: policy.decision,
					meta: { executionId: options.executionId, step: key },
				},
			],
			{ expectedSeq: seq, tenant: options.tenant, actor: options.actor },
		);
		seq = policyAppend.appended.at(-1)?.seq ?? seq;
		const effect = policy.decision.effect;
		if (effect !== "allow" && effect !== "require-approval") {
			await append("runbook.FixBlocked", key, "blocked", {
				reason: `policy-${effect}`,
			});
			return {
				executionId: options.executionId,
				status: "blocked",
				completedActions: completed,
				reason: `policy-${effect}`,
			};
		}
		if (
			(fix.gate === "require-approval" || effect === "require-approval") &&
			!(await options.authorizeApproval?.({
				executionId: options.executionId,
				action: key,
				actor: options.actor,
			}))
		) {
			await append("runbook.FixBlocked", key, "blocked", {
				reason: "approval-required",
			});
			return {
				executionId: options.executionId,
				status: "blocked",
				completedActions: completed,
				reason: "approval-required",
			};
		}
		if (history.started.includes(key)) {
			const observed = await action.verify(fix.args, options.executionId);
			if (!observed.satisfied)
				throw new RunbookExecutionError(
					"SDK_RUNBOOK_EFFECT_AMBIGUOUS",
					"An interrupted effect is not verified; refusing to repeat a possibly committed mutation",
				);
			await append("runbook.RemediationCompleted", key, "verified", {
				evidence: observed.evidence,
				recovered: true,
			});
			completed.push(key);
			continue;
		}
		await append("runbook.RemediationStarted", key, "started", {});
		try {
			await action.execute(fix.args, options.executionId);
			const observed = await action.verify(fix.args, options.executionId);
			if (!observed.satisfied)
				throw new RunbookExecutionError(
					"SDK_RUNBOOK_EFFECT_UNVERIFIED",
					"Remediation returned without satisfying its observed postcondition",
				);
			await append("runbook.RemediationCompleted", key, "verified", {
				evidence: observed.evidence,
			});
			completed.push(key);
		} catch (error) {
			await append("runbook.Failed", key, "failed", {
				code:
					error instanceof RunbookExecutionError
						? error.code
						: "SDK_RUNBOOK_EFFECT_FAILED",
			});
			throw error;
		}
	}
	if (selected === 0) {
		await append("runbook.FixBlocked", "classification", "blocked", {
			reason: "no-matching-fix",
		});
		return {
			executionId: options.executionId,
			status: "blocked",
			completedActions: completed,
			reason: "no-matching-fix",
		};
	}
	await append("runbook.Completed", "complete", "completed", {
		completedActions: completed,
	});
	await options.store.snapshot(
		stream,
		{
			completedActions: completed,
			status: "completed",
			executionId: options.executionId,
		},
		seq,
	);
	return {
		executionId: options.executionId,
		status: "completed",
		completedActions: completed,
		reason: "verified",
	};
}
