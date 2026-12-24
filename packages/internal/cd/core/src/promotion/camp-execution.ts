import { randomUUID } from "node:crypto";
import type {
	DurableEventStore,
	EventEnvelope,
	EventInput,
	JsonValue,
} from "@hobo/core";
import {
	createSagaCompletedEvent,
	createSagaStartedEvent,
	createSagaStepEmittedEvent,
} from "@hobo/data-events";
import { isJsonArray } from "../builds/json.js";
import { CD_DEFAULTS, CD_STREAMS } from "../events.js";
import type { CampId, CdContext } from "../ports.js";
import { streamRevision } from "../posture/journal.js";
import { isJsonObject, isNumber, isText, toJsonValue } from "./journal.js";
import { SAGA_FACT } from "./state.js";

export const CAMP_EXECUTION_SAGA = "cd.camp-execution" as const;

export type CampOperation =
	`${"promotion" | "rollback" | "teardown"}:${string}`;

export type CampResolution = "settled" | "unchanged" | "interrupted";

export type CampClaim = Readonly<{
	operation: CampOperation | "";
	interrupted: string;
	displaced: readonly string[];
	origin: string;
	fence: () => Promise<void>;
	run: <T>(effect: () => Promise<T>) => Promise<T>;
	release: (resolution: CampResolution) => Promise<void>;
}>;

export type CampContention = Readonly<{
	state: "held" | "in-doubt";
	operation: string;
}>;

export type CampAcquisition =
	| Readonly<{ ok: true; claim: CampClaim }>
	| Readonly<{ ok: false; contention: CampContention }>;

export class CampClaimLost extends Error {
	constructor(readonly campId: string) {
		super(`the execution claim on Camp ${campId} is no longer held`);
		this.name = "CampClaimLost";
	}
}

type Tail = Readonly<{
	revision: number;
	sagaId: string;
	operation: string;
	expiresAtMs: number | undefined;
	doubt: string;
	displaced: readonly string[];
	origin: string;
}>;

const FREE: Tail = {
	revision: 0,
	sagaId: "",
	operation: "",
	expiresAtMs: undefined,
	doubt: "",
	displaced: [],
	origin: "",
};

function text(value: JsonValue | undefined): string {
	return isText(value) ? String(value) : "";
}

function operations(value: JsonValue | undefined): readonly string[] {
	return isJsonArray(value) ? value.filter(isText).map(String) : [];
}

function tailOf(event: EventEnvelope): Tail {
	const expiry = event.meta?.campExecutionExpiresAtMs;
	const data = event.data;
	return {
		revision: event.seq,
		sagaId: isJsonObject(data) && isText(data.sagaId) ? data.sagaId : "",
		operation: text(event.meta?.campExecutionOperation),
		expiresAtMs:
			event.type === SAGA_FACT.completed
				? undefined
				: isNumber(expiry)
					? Number(expiry)
					: 0,
		doubt: text(event.meta?.campExecutionDoubt),
		displaced: operations(event.meta?.campExecutionDisplaced),
		origin: text(event.meta?.campExecutionOrigin),
	};
}

export function createCampExecution(
	d: Readonly<{ store: DurableEventStore; tenant: string }>,
) {
	async function tail(campId: string): Promise<Tail> {
		const stream = CD_STREAMS.campExecution(campId);
		const revision = await streamRevision(d.store, stream);
		if (revision === 0) return FREE;
		let last: EventEnvelope | undefined;
		for await (const event of d.store.read(stream, revision - 1)) last = event;
		if (!last) throw new Error(`Camp ${campId} execution claim is unreadable`);
		return tailOf(last);
	}

	async function append(
		campId: string,
		head: Tail,
		sagaId: string,
		event: EventInput,
		ctx: CdContext,
	): Promise<boolean> {
		try {
			await d.store.append(CD_STREAMS.campExecution(campId), [event], {
				expectedSeq: head.revision,
				actor: ctx.principal,
				tenant: d.tenant,
			});
			return true;
		} catch (error) {
			const now = await tail(campId);
			if (now.revision === head.revision) throw error;
			return now.sagaId === sagaId && now.revision === head.revision + 1;
		}
	}

	function interruptedOperation(head: Tail, nowMs: number): string {
		if (head.expiresAtMs === undefined) return head.doubt;
		return nowMs >= head.expiresAtMs ? head.operation : "";
	}

	function claimOf(
		campId: CampId,
		operation: CampOperation,
		sagaId: string,
		inherited: string,
		displaced: readonly string[],
		origin: string,
		ctx: CdContext,
	): CampClaim {
		let renewAtMs = ctx.now() + CD_DEFAULTS.leaseRenewMs;
		let released = false;
		let turn: Promise<void> = Promise.resolve();
		const own = async (): Promise<Tail> => {
			const head = await tail(campId);
			if (released || head.sagaId !== sagaId || head.expiresAtMs === undefined)
				throw new CampClaimLost(campId);
			return head;
		};
		const verify = async () => {
			const head = await own();
			if (ctx.now() < renewAtMs) return;
			const fact = createSagaStepEmittedEvent({
				sagaId,
				step: `${campId}|execution-renewed`,
				emittedType: operation,
			});
			const renewed = await append(
				campId,
				head,
				sagaId,
				{
					type: SAGA_FACT.stepEmitted,
					data: toJsonValue(fact.data),
					meta: {
						campExecutionOperation: operation,
						campExecutionExpiresAtMs: ctx.now() + CD_DEFAULTS.leaseTtlMs,
						campExecutionDisplaced: [...displaced],
						campExecutionOrigin: origin,
					},
				},
				ctx,
			);
			if (renewed) renewAtMs = ctx.now() + CD_DEFAULTS.leaseRenewMs;
			else await own();
		};
		const fence = () => {
			const next = turn.then(verify);
			turn = next.catch(() => undefined);
			return next;
		};
		return {
			operation,
			interrupted: inherited,
			displaced,
			origin,
			fence,
			async run(effect) {
				await fence();
				const heartbeat = setInterval(() => {
					fence().catch(() => undefined);
				}, CD_DEFAULTS.leaseRenewMs);
				heartbeat.unref();
				try {
					return await effect();
				} finally {
					clearInterval(heartbeat);
				}
			},
			async release(resolution) {
				await turn;
				const doubt =
					resolution === "interrupted"
						? operation
						: resolution === "unchanged"
							? inherited
							: "";
				const fact = createSagaCompletedEvent({ sagaId, outcome: resolution });
				for (let attempt = 0; attempt < 2; attempt += 1)
					try {
						const head = await tail(campId);
						if (head.sagaId !== sagaId || head.expiresAtMs === undefined) break;
						const recorded = await append(
							campId,
							head,
							sagaId,
							{
								type: SAGA_FACT.completed,
								data: toJsonValue(fact.data),
								meta: {
									campExecutionOperation: operation,
									campExecutionDoubt: doubt,
									campExecutionDisplaced:
										resolution === "settled" ? [] : [...displaced],
									campExecutionOrigin: origin,
								},
							},
							ctx,
						);
						if (recorded) break;
					} catch {}
				released = true;
			},
		};
	}

	return {
		async interrupted(campId: CampId, ctx: CdContext): Promise<string> {
			return interruptedOperation(await tail(campId), ctx.now());
		},

		async claimed(campId: CampId, operation: CampOperation): Promise<boolean> {
			for await (const event of d.store.read(CD_STREAMS.campExecution(campId)))
				if (tailOf(event).operation === operation) return true;
			return false;
		},

		async acquire(
			input: Readonly<{
				campId: CampId;
				operation: CampOperation;
				reconciles?: (interrupted: string) => boolean;
			}>,
			ctx: CdContext,
		): Promise<CampAcquisition> {
			const { campId, operation } = input;
			const sagaId = `${CAMP_EXECUTION_SAGA}:${randomUUID()}`;
			const head = await tail(campId);
			if (head.expiresAtMs !== undefined && ctx.now() < head.expiresAtMs)
				return {
					ok: false,
					contention: { state: "held", operation: head.operation },
				};
			const doubt = interruptedOperation(head, ctx.now());
			if (
				doubt !== "" &&
				doubt !== operation &&
				input.reconciles?.(doubt) !== true
			)
				return {
					ok: false,
					contention: { state: "in-doubt", operation: doubt },
				};
			const origin = doubt === "" ? sagaId : head.origin || head.sagaId;
			const displaced = [...new Set([...head.displaced, doubt])].filter(
				(item) => item !== "" && item !== operation,
			);
			const fact = createSagaStartedEvent({
				sagaId,
				name: `${CAMP_EXECUTION_SAGA}/${operation}`,
				triggerType: "camp.ExecutionRequested",
			});
			await append(
				campId,
				head,
				sagaId,
				{
					type: SAGA_FACT.started,
					data: toJsonValue(fact.data),
					meta: {
						campExecutionOperation: operation,
						campExecutionExpiresAtMs: ctx.now() + CD_DEFAULTS.leaseTtlMs,
						campExecutionDisplaced: [...displaced],
						campExecutionOrigin: origin,
					},
				},
				ctx,
			);
			const acquired = await tail(campId);
			return acquired.sagaId === sagaId
				? {
						ok: true,
						claim: claimOf(
							campId,
							operation,
							sagaId,
							doubt,
							displaced,
							origin,
							ctx,
						),
					}
				: {
						ok: false,
						contention: { state: "held", operation: acquired.operation },
					};
		},
	};
}
