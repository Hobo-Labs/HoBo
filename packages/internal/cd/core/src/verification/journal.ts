import {
	create,
	fromJson,
	type JsonObject,
	type JsonValue,
	toJson,
} from "@bufbuild/protobuf";
import type { EventEnvelope, EventInput } from "@hobo/core";
import {
	type EvidenceObservationRecord,
	EvidenceObservationRecordSchema,
	type VerificationResultRecord,
	VerificationResultRecordSchema,
	VerificationStopCause,
	type VerificationStoppedRecord,
	VerificationStoppedRecordSchema,
	VerificationVerdict,
} from "../_generated/cd_pb.js";
import { checkVerificationRerunRecord } from "../_generated/cue/verification/parse.js";
import type { VerificationRerunRecord } from "../_generated/cue/verification/types.js";
import { CD_EVENTS } from "../events.js";
import type {
	BuildId,
	CampId,
	RolloutId,
	SetId,
	VerificationDeployment,
	VerificationId,
} from "../ports.js";
import { isJsonObject, isJsonString, jsonOf } from "./json.js";
import { reason, type VerificationReasonCode } from "./reasons.js";
import {
	decodeVerificationSpec,
	type ParsedVerificationSpec,
	parseVerificationSpec,
} from "./spec.js";

export type VerificationState = Readonly<{
	id: VerificationId;
	buildId: BuildId;
	campId: CampId;
	cohortAware: boolean;
	deployment?: VerificationDeployment;
	spec: ParsedVerificationSpec | undefined;
	startedAtMs: number;
	evidence: readonly EvidenceObservationRecord[];
	result: VerificationResultRecord | undefined;
	rerun?: VerificationRerunRecord;
	stopped?: VerificationStoppedRecord;
	seq: number;
}>;

function text(value: JsonValue | undefined): string {
	return isJsonString(value) ? value : "";
}

export function startedBody(
	input: Readonly<{
		id: VerificationId;
		buildId: BuildId;
		campId: CampId;
		cohortAware: boolean;
		deployment?: VerificationDeployment;
		startedAtMs: number;
		spec: JsonValue;
		rerun?: VerificationRerunRecord;
	}>,
): JsonObject {
	return {
		verificationId: input.id,
		buildId: input.buildId,
		campId: input.campId,
		cohortAware: input.cohortAware,
		...(input.deployment && { deployment: input.deployment }),
		startedAt: new Date(input.startedAtMs).toISOString(),
		spec: input.spec,
		...(input.rerun && { rerun: { ...input.rerun } }),
	};
}

export function evidenceBody(record: EvidenceObservationRecord): JsonValue {
	return toJson(EvidenceObservationRecordSchema, record);
}

export function resultBody(record: VerificationResultRecord): JsonValue {
	return toJson(VerificationResultRecordSchema, record);
}

const STOP_REASONS = {
	[VerificationStopCause.REQUESTED]: "verification-stopped",
	[VerificationStopCause.SUPERSEDED]: "verification-revision-superseded",
	[VerificationStopCause.UNOBSERVED]: "verification-revision-unobserved",
} satisfies Readonly<
	Record<
		Exclude<VerificationStopCause, VerificationStopCause.UNSPECIFIED>,
		VerificationReasonCode
	>
>;

export type StoppedVerification = Readonly<{
	result: VerificationResultRecord;
	events: EventInput[];
}>;

export function stoppedEvents(
	state: VerificationState,
	stop: Readonly<{
		cause: keyof typeof STOP_REASONS;
		reason: string;
		atMs: number;
		requestedBy?: string;
		decisionId?: string;
	}>,
): StoppedVerification {
	const at = new Date(stop.atMs).toISOString();
	const result = create(VerificationResultRecordSchema, {
		verificationId: state.id,
		buildId: state.buildId,
		campId: state.campId,
		verdict: VerificationVerdict.INCONCLUSIVE,
		startedAt: new Date(state.startedAtMs).toISOString(),
		finishedAt: at,
		reasons: [reason(STOP_REASONS[stop.cause], stop.reason, state.id)],
	});
	const stopped = create(VerificationStoppedRecordSchema, {
		verificationId: state.id,
		cause: stop.cause,
		reason: stop.reason,
		stoppedAt: at,
		...(stop.requestedBy && { requestedBy: stop.requestedBy }),
		...(stop.decisionId && { decisionId: stop.decisionId }),
	});
	return {
		result,
		events: [
			{
				type: CD_EVENTS.VerificationStopped,
				data: toJson(VerificationStoppedRecordSchema, stopped),
			},
			{ type: CD_EVENTS.VerificationCompleted, data: resultBody(result) },
		],
	};
}

function decodeStarted<D>(
	body: D,
): Omit<VerificationState, "evidence" | "result" | "seq"> | undefined {
	const data = jsonOf(body);
	if (!isJsonObject(data)) return undefined;
	const startedAtMs = Date.parse(text(data.startedAt));
	if (!Number.isFinite(startedAtMs)) return undefined;
	const rerun =
		data.rerun === undefined
			? undefined
			: checkVerificationRerunRecord(data.rerun);
	if (rerun && !rerun.ok) return undefined;
	let spec: ParsedVerificationSpec | undefined;
	try {
		const parsed = isJsonObject(data.spec)
			? parseVerificationSpec(decodeVerificationSpec(data.spec))
			: undefined;
		spec = parsed?.ok ? parsed.value : undefined;
	} catch {
		spec = undefined;
	}
	const rolloutId = isJsonObject(data.deployment)
		? text(data.deployment.rolloutId)
		: "";
	const setId = isJsonObject(data.deployment)
		? text(data.deployment.setId)
		: "";
	return {
		id: text(data.verificationId) as VerificationId,
		buildId: text(data.buildId) as BuildId,
		campId: text(data.campId) as CampId,
		cohortAware: data.cohortAware === true,
		...(rolloutId &&
			setId && {
				deployment: {
					rolloutId: rolloutId as RolloutId,
					setId: setId as SetId,
				},
			}),
		spec,
		startedAtMs,
		...(rerun && { rerun: rerun.value }),
	};
}

function decodeRecord<T>(decode: () => T): T | undefined {
	try {
		return decode();
	} catch {
		return undefined;
	}
}

export function foldVerification(
	events: Iterable<EventEnvelope>,
): VerificationState | undefined {
	let state: VerificationState | undefined;
	for (const event of events) {
		if (event.type === CD_EVENTS.VerificationStarted) {
			const started = decodeStarted(event.data);
			if (started)
				state = { ...started, evidence: [], result: undefined, seq: event.seq };
			continue;
		}
		if (!state) continue;
		const json = jsonOf(event.data);
		if (
			event.type === CD_EVENTS.RolloutEvidenceObserved &&
			isJsonObject(json)
		) {
			const record = decodeRecord(() =>
				fromJson(EvidenceObservationRecordSchema, json),
			);
			state = {
				...state,
				evidence: record ? [...state.evidence, record] : state.evidence,
				seq: event.seq,
			};
		} else if (
			event.type === CD_EVENTS.VerificationStopped &&
			isJsonObject(json)
		) {
			const stopped = decodeRecord(() =>
				fromJson(VerificationStoppedRecordSchema, json),
			);
			state = { ...state, ...(stopped && { stopped }), seq: event.seq };
		} else if (
			event.type === CD_EVENTS.VerificationCompleted &&
			isJsonObject(json)
		) {
			const record = decodeRecord(() =>
				fromJson(VerificationResultRecordSchema, json),
			);
			state = { ...state, result: record ?? state.result, seq: event.seq };
		} else {
			state = { ...state, seq: event.seq };
		}
	}
	return state;
}
