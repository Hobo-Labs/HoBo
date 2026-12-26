import { create, type JsonValue, toJson } from "@bufbuild/protobuf";
import type { HttpTransport } from "@hobo/core";
import {
	type ActionEndpointRecord,
	ActionEndpointRecordSchema,
	ActionExecutionRecordSchema,
	ActionExecutionRequestRecordSchema,
	ActionExecutionStatus,
	type ReasonRecord,
} from "../_generated/cd_pb.js";
import {
	checkActionExecutionRecord,
	checkLoopbackActionExecutor,
	checkRemoteActionExecutor,
} from "../_generated/cue/unnamed/parse.js";
import {
	type ActionExecutor,
	type ActionRequest,
	ActionUnansweredError,
	type CredentialResolver,
} from "../ports.js";
import { decode, iso } from "../promotion/journal.js";
import { ACTION_UNANSWERED, reason } from "../promotion/reasons.js";

export const ACTION_CREDENTIAL_SCOPE = "cd.action.execute";

const MAX_RESPONSE_BYTES = 16_384;
const REQUEST_TIMEOUT_MS = 5_000;

export function parseActionExecutors(
	input: readonly JsonValue[],
): readonly ActionEndpointRecord[] {
	const names = new Set<string>();
	const owners = new Map<string, string>();
	return input.map((declared, index) => {
		const executor =
			checkRemoteActionExecutor(declared).ok ||
			checkLoopbackActionExecutor(declared).ok
				? decode(ActionEndpointRecordSchema, declared)
				: undefined;
		if (!executor || !URL.canParse(executor.endpoint))
			throw new Error(
				`action executor ${index} needs a slug name, an https endpoint with an owner:// credentialRef (or a loopback http endpoint) and its actions`,
			);
		if (names.has(executor.name))
			throw new Error(`action executor ${executor.name} is declared twice`);
		names.add(executor.name);
		for (const action of executor.actions) {
			const owner = owners.get(action);
			if (owner !== undefined)
				throw new Error(
					`action ${action} is declared by ${owner} and ${executor.name}`,
				);
			owners.set(action, executor.name);
		}
		return executor;
	});
}

export function createHttpActionExecutor(
	d: Readonly<{
		executors: readonly ActionEndpointRecord[];
		http: HttpTransport;
		credentials: CredentialResolver;
		onUnanswered: (
			failure: Readonly<{
				action: string;
				idempotencyKey: string;
				reason: ReasonRecord;
			}>,
		) => void;
	}>,
): ActionExecutor {
	const byAction = new Map<string, ActionEndpointRecord>();
	for (const executor of d.executors)
		for (const action of executor.actions) byAction.set(action, executor);

	async function ask(
		request: ActionRequest,
	): Promise<Awaited<ReturnType<ActionExecutor["execute"]>>> {
		const { action } = request;
		const unanswered = (
			code: (typeof ACTION_UNANSWERED)[keyof typeof ACTION_UNANSWERED],
			message: string,
			remediation: string,
		) => new ActionUnansweredError(reason(code, message, remediation, action));
		const executor = byAction.get(action);
		if (!executor)
			throw unanswered(
				ACTION_UNANSWERED.undeclared,
				`No executor declares action ${action} any more.`,
				"Declare the executor that ran it again until the promotion ends.",
			);
		const { name, credentialRef } = executor;
		const token =
			credentialRef === ""
				? undefined
				: await d.credentials
						.resolve(credentialRef, ACTION_CREDENTIAL_SCOPE)
						.then(
							(resolved) => resolved.token,
							() => undefined,
						);
		if (credentialRef !== "" && !token)
			throw unanswered(
				ACTION_UNANSWERED.credential,
				`The credential of action executor ${name} could not be read.`,
				`Check that the owner's store holds ${credentialRef}.`,
			);
		const response = await d
			.http({
				method: "PUT",
				url: `${executor.endpoint}/executions/${request.idempotencyKey}`,
				headers: {
					accept: "application/json",
					"content-type": "application/json",
					...(token && { authorization: `Bearer ${token}` }),
				},
				body: JSON.stringify(
					toJson(
						ActionExecutionRequestRecordSchema,
						create(ActionExecutionRequestRecordSchema, {
							action,
							attempt: request.attempt,
							inputs: [...request.inputs],
							subject: request.subject,
							deadlineAt: iso(request.deadlineAtMs),
							compensates: request.compensates ?? "",
						}),
					),
				),
				timeoutMs: REQUEST_TIMEOUT_MS,
				maxResponseBytes: MAX_RESPONSE_BYTES,
			})
			.catch(() => {
				throw unanswered(
					ACTION_UNANSWERED.unreachable,
					`Action executor ${name} did not answer.`,
					"Check that the executor runs and answers within 5 seconds.",
				);
			});
		if (response.status !== 200)
			throw unanswered(
				ACTION_UNANSWERED.refused,
				`Action executor ${name} answered HTTP ${response.status}.`,
				"Check the executor's endpoint, credential and log.",
			);
		const execution = readExecution(response.body);
		if (execution?.idempotencyKey !== request.idempotencyKey)
			throw unanswered(
				ACTION_UNANSWERED.invalid,
				`Action executor ${name} sent an answer that is not the execution asked for.`,
				"Answer with an ActionExecutionRecord for the key in the path.",
			);
		if (execution.status === ActionExecutionStatus.SUCCEEDED)
			return { ok: true, value: { status: "succeeded" } };
		if (
			execution.status === ActionExecutionStatus.FAILED &&
			execution.attempt === request.attempt
		)
			return {
				ok: false,
				reasons: [
					reason(
						"action-failed",
						`Executor ${name} reported that action ${action} failed.`,
						`Read operation ${request.idempotencyKey} in the executor's own record.`,
						action,
					),
				],
			};
		return { ok: true, value: { status: "running" } };
	}

	return {
		async supports({ action }) {
			return byAction.has(action);
		},
		execute: (request) =>
			ask(request).catch((error) => {
				if (error instanceof ActionUnansweredError)
					d.onUnanswered({
						action: request.action,
						idempotencyKey: request.idempotencyKey,
						reason: error.reason,
					});
				throw error;
			}),
	};
}

function readExecution(body: string) {
	try {
		const answer: JsonValue = JSON.parse(body);
		return checkActionExecutionRecord(answer).ok
			? decode(ActionExecutionRecordSchema, answer)
			: undefined;
	} catch {
		return undefined;
	}
}
