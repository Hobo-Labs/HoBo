import {
	create,
	fromJson,
	type JsonObject,
	type JsonValue,
	toJson,
} from "@bufbuild/protobuf";
import type { EventEnvelope } from "@hobo/core";
import {
	type ObligationRef,
	ObligationRefSchema,
	type ReasonRecord,
	ReasonRecordSchema,
	type RolloutPlanRecord,
	RolloutPlanRecordSchema,
	VerificationVerdict,
} from "../_generated/cd_pb.js";
import { CD_EVENTS } from "../events.js";
import type { BuildId, CampId, RolloutId, VerificationId } from "../ports.js";
import {
	isJsonArray,
	isJsonObject,
	jsonOf,
	num,
	objectOf,
	strings,
	text,
} from "./json.js";

export const ROLLOUT_LEDGER = Object.freeze({
	stream: (rolloutId: string) => `cd-rollout-${rolloutId}`,
	started: "rollout.RampStarted",
	capacityReserved: "rollout.CapacityReserved",
	shiftRequested: "rollout.ShiftRequested",
	shifted: "rollout.Shifted",
	trafficObserved: "rollout.TrafficObserved",
	verificationStarted: "rollout.VerificationStarted",
	stageVerified: "rollout.StageVerified",
	approvalRequested: "rollout.StageApprovalRequested",
	held: "rollout.Held",
	released: "rollout.Released",
	advanced: "rollout.Advanced",
	trialStarted: "rollout.TrialStarted",
	trialShifted: "rollout.TrialShifted",
	trialRestoring: "rollout.TrialRestoring",
	trialEnded: "rollout.TrialEnded",
	trialVoided: "rollout.TrialVoided",
	rollbackStarted: "rollout.RollbackStarted",
	rollbackDeltaOpened: "rollout.RollbackDeltaOpened",
	finished: "rollout.Finished",
	engineCommanded: "rollout.EngineCommanded",
} as const);

const {
	stream: _stream,
	engineCommanded: _command,
	...ROLLOUT_FACTS
} = ROLLOUT_LEDGER;
const CURRENT_FACTS: ReadonlySet<string> = new Set(
	Object.values(ROLLOUT_FACTS),
);

export class UnsupportedRolloutEvent extends Error {
	readonly code = "rollout-journal-unsupported";
	constructor(
		readonly streamId: string,
		readonly seq: number,
		readonly eventType: string,
	) {
		super(
			`Unsupported rollout event ${eventType} at ${streamId} sequence ${seq}. Preserve the journal and inspect an offline copy before resuming.`,
		);
		this.name = "UnsupportedRolloutEvent";
	}
}

export function rolloutEngineStream(rolloutId: string): string {
	return `cd-rollout-engine-${rolloutId}`;
}

export function requireRolloutCommand(event: EventEnvelope): void {
	if (event.type !== ROLLOUT_LEDGER.engineCommanded)
		throw new UnsupportedRolloutEvent(event.streamId, event.seq, event.type);
}

export type ShiftPhase = "stage" | "rollback";
export type VerificationPhase = "idle" | "stage";
export type FinishedStatus = "promoted" | "rolled-back" | "failed";

export type ShiftRecord = Readonly<{
	planId: string;
	percent: number;
	requestedAtMs: number;
	acknowledged?: Readonly<{
		planId: string;
		realized: string;
		notes: readonly string[];
	}>;
	observed: boolean;
}>;

export type CampStageState = Readonly<{
	shift?: ShiftRecord;
	idleVerificationId?: string;
	idleVerdict?: VerificationVerdict;
	verificationId?: string;
	verifySinceMs?: number;
	verdict?: VerificationVerdict;
	approvalRequestId?: string;
	advanced: boolean;
}>;

export type RollbackState = Readonly<{
	reason: ReasonRecord;
	startedAtMs: number;
	zero: ReadonlyMap<string, ShiftRecord>;
	deltas: ReadonlyMap<string, string>;
	settled: ReadonlyMap<string, string>;
}>;

export type TrialPhase = "reduce" | "restore";

export type OpenTrial = Readonly<{
	campId: string;
	receipt: string;
	servingPlanId: string;
	reducePlanId: string;
	restorePlanId: string;
	percent: number;
	deadlineAtMs: number;
	restoring: boolean;
	acknowledged: ReadonlySet<TrialPhase>;
}>;

export type TrialOutcome = "open" | "restored" | "superseded" | "voided";

export type RolloutLedgerState = Readonly<{
	rolloutId: RolloutId;
	plan: RolloutPlanRecord;
	buildId: BuildId;
	windows: readonly string[];
	obligations: readonly ObligationRef[];
	plannedAtMs: number;
	refused: boolean;
	startedAtMs?: number;
	capacity: ReadonlyMap<string, string>;
	stages: ReadonlyMap<string, CampStageState>;
	exposure: ReadonlyMap<string, number>;
	observedExposure: ReadonlyMap<string, number>;
	serving: ReadonlyMap<string, string>;
	trial?: OpenTrial;
	superseded?: OpenTrial;
	trials: ReadonlyMap<string, TrialOutcome>;
	hold?: ReasonRecord;
	rollback?: RollbackState;
	finished?: Readonly<{
		status: FinishedStatus;
		reasons: readonly ReasonRecord[];
	}>;
	lastProgressAtMs: number;
	seq: number;
}>;

export function stageKey(campId: string, stageIndex: number): string {
	return `${campId}#${stageIndex}`;
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

function msOf(value: JsonValue | undefined): number | undefined {
	const ms = Date.parse(text(value));
	return Number.isFinite(ms) ? ms : undefined;
}

function reasonJson(record: ReasonRecord): JsonValue {
	return toJson(ReasonRecordSchema, record);
}

function decode<T>(fn: () => T): T | undefined {
	try {
		return fn();
	} catch {
		return undefined;
	}
}

function reasonOf(value: JsonValue | undefined): ReasonRecord | undefined {
	return isJsonObject(value)
		? decode(() => fromJson(ReasonRecordSchema, value))
		: undefined;
}

function reasonsOf(value: JsonValue | undefined): readonly ReasonRecord[] {
	if (!isJsonArray(value)) return [];
	const out: ReasonRecord[] = [];
	for (const item of value) {
		const parsed = reasonOf(item);
		if (parsed) out.push(parsed);
	}
	return out;
}

function verdictOf(value: JsonValue | undefined): VerificationVerdict {
	const name = text(value);
	if (name === "VERIFICATION_VERDICT_PASS") return VerificationVerdict.PASS;
	if (name === "VERIFICATION_VERDICT_FAIL") return VerificationVerdict.FAIL;
	if (name === "VERIFICATION_VERDICT_INCONCLUSIVE")
		return VerificationVerdict.INCONCLUSIVE;
	return VerificationVerdict.UNSPECIFIED;
}

export function verdictName(verdict: VerificationVerdict): string {
	return `VERIFICATION_VERDICT_${VerificationVerdict[verdict]}`;
}

export function loweredBody(
	input: Readonly<{
		plan: RolloutPlanRecord;
		buildId: BuildId;
		windows: readonly string[];
		obligations: readonly ObligationRef[];
		atMs: number;
		refused: boolean;
	}>,
): JsonObject {
	return {
		plan: toJson(RolloutPlanRecordSchema, input.plan),
		buildId: input.buildId,
		windows: [...input.windows],
		obligations: input.obligations.map((o) => toJson(ObligationRefSchema, o)),
		refused: input.refused,
		at: iso(input.atMs),
	};
}

export const bodies = Object.freeze({
	started: (atMs: number): JsonObject => ({ at: iso(atMs) }),
	capacityReserved: (
		campId: string,
		reservationId: string,
		atMs: number,
	): JsonObject => ({
		campId,
		reservationId,
		at: iso(atMs),
	}),
	shiftRequested: (
		input: Readonly<{
			campId: string;
			stageIndex: number;
			phase: ShiftPhase;
			percent: number;
			planId: string;
			atMs: number;
		}>,
	): JsonObject => ({
		campId: input.campId,
		stageIndex: input.stageIndex,
		phase: input.phase,
		percent: input.percent,
		planId: input.planId,
		at: iso(input.atMs),
	}),
	shifted: (
		input: Readonly<{
			campId: string;
			stageIndex: number;
			phase: ShiftPhase;
			planId: string;
			realized: string;
			notes: readonly string[];
			atMs: number;
		}>,
	): JsonObject => ({
		campId: input.campId,
		stageIndex: input.stageIndex,
		phase: input.phase,
		planId: input.planId,
		realized: input.realized,
		notes: [...input.notes],
		at: iso(input.atMs),
	}),
	trafficObserved: (
		input: Readonly<{
			campId: string;
			stageIndex: number;
			phase: ShiftPhase;
			planId: string;
			atMs: number;
		}>,
	): JsonObject => ({
		campId: input.campId,
		stageIndex: input.stageIndex,
		phase: input.phase,
		planId: input.planId,
		at: iso(input.atMs),
	}),
	verificationStarted: (
		input: Readonly<{
			campId: string;
			stageIndex: number;
			phase: VerificationPhase;
			verificationId: string;
			atMs: number;
		}>,
	): JsonObject => ({
		campId: input.campId,
		stageIndex: input.stageIndex,
		phase: input.phase,
		verificationId: input.verificationId,
		at: iso(input.atMs),
	}),
	stageVerified: (
		input: Readonly<{
			campId: string;
			stageIndex: number;
			phase: VerificationPhase;
			verificationId: string;
			verdict: VerificationVerdict;
			atMs: number;
		}>,
	): JsonObject => ({
		campId: input.campId,
		stageIndex: input.stageIndex,
		phase: input.phase,
		verificationId: input.verificationId,
		verdict: verdictName(input.verdict),
		at: iso(input.atMs),
	}),
	approvalRequested: (
		campId: string,
		stageIndex: number,
		requestId: string,
		atMs: number,
	): JsonObject => ({
		campId,
		stageIndex,
		requestId,
		at: iso(atMs),
	}),
	held: (hold: ReasonRecord, atMs: number): JsonObject => ({
		reason: reasonJson(hold),
		at: iso(atMs),
	}),
	released: (atMs: number): JsonObject => ({ at: iso(atMs) }),
	advanced: (campId: string, stageIndex: number, atMs: number): JsonObject => ({
		campId,
		stageIndex,
		at: iso(atMs),
	}),
	trialStarted: (
		trial: Omit<OpenTrial, "restoring" | "acknowledged">,
		atMs: number,
	): JsonObject => ({
		campId: trial.campId,
		receipt: trial.receipt,
		servingPlanId: trial.servingPlanId,
		reducePlanId: trial.reducePlanId,
		restorePlanId: trial.restorePlanId,
		percent: trial.percent,
		deadlineAt: iso(trial.deadlineAtMs),
		at: iso(atMs),
	}),
	trialShifted: (
		receipt: string,
		phase: TrialPhase,
		realized: string,
		atMs: number,
	): JsonObject => ({ receipt, phase, realized, at: iso(atMs) }),
	trialRestoring: (receipt: string, atMs: number): JsonObject => ({
		receipt,
		at: iso(atMs),
	}),
	trialVoided: (receipt: string, atMs: number): JsonObject => ({
		receipt,
		at: iso(atMs),
	}),
	trialEnded: (receipt: string, planId: string, atMs: number): JsonObject => ({
		receipt,
		planId,
		at: iso(atMs),
	}),
	rollbackStarted: (why: ReasonRecord, atMs: number): JsonObject => ({
		reason: reasonJson(why),
		at: iso(atMs),
	}),
	rollbackDeltaOpened: (
		campId: string,
		deltaId: string,
		why: string,
		atMs: number,
	): JsonObject => ({
		campId,
		deltaId,
		why,
		at: iso(atMs),
	}),
	finished: (
		status: FinishedStatus,
		reasons: readonly ReasonRecord[],
		atMs: number,
	): JsonObject => ({
		status,
		reasons: reasons.map(reasonJson),
		at: iso(atMs),
	}),
});

function decodeLowered(
	data: JsonObject,
	rolloutId: RolloutId,
	seq: number,
): RolloutLedgerState | undefined {
	const plannedAtMs = msOf(data.at);
	const planJson = objectOf(data.plan);
	const plan = planJson
		? decode(() => fromJson(RolloutPlanRecordSchema, planJson))
		: undefined;
	if (plannedAtMs === undefined || !plan || plan.rolloutId !== rolloutId)
		return undefined;
	const obligations: ObligationRef[] = [];
	if (isJsonArray(data.obligations))
		for (const item of data.obligations) {
			const parsed = isJsonObject(item)
				? decode(() => fromJson(ObligationRefSchema, item))
				: undefined;
			if (parsed) obligations.push(parsed);
		}
	return {
		rolloutId,
		plan,
		buildId: text(data.buildId) as BuildId,
		windows: strings(data.windows),
		obligations,
		plannedAtMs,
		refused: data.refused === true,
		capacity: new Map(),
		stages: new Map(),
		exposure: new Map(),
		observedExposure: new Map(),
		serving: new Map(),
		trials: new Map(),
		lastProgressAtMs: plannedAtMs,
		seq,
	};
}

function withStage(
	state: RolloutLedgerState,
	campId: string,
	stageIndex: number,
	update: (prev: CampStageState) => CampStageState,
): RolloutLedgerState {
	const key = stageKey(campId, stageIndex);
	const stages = new Map(state.stages);
	stages.set(key, update(stages.get(key) ?? { advanced: false }));
	return { ...state, stages };
}

function withRollback(
	state: RolloutLedgerState,
	update: (prev: RollbackState) => RollbackState,
): RolloutLedgerState {
	return state.rollback
		? { ...state, rollback: update(state.rollback) }
		: state;
}

function applyShift(
	state: RolloutLedgerState,
	data: JsonObject,
	update: (prev: ShiftRecord | undefined) => ShiftRecord | undefined,
): RolloutLedgerState {
	const campId = text(data.campId);
	const stageIndex = num(data.stageIndex) ?? 0;
	if (text(data.phase) === "rollback")
		return withRollback(state, (rollback) => {
			const zero = new Map(rollback.zero);
			const next = update(zero.get(campId));
			if (next) zero.set(campId, next);
			return { ...rollback, zero };
		});
	return withStage(state, campId, stageIndex, (prev) => {
		const shift = update(prev.shift);
		return shift ? { ...prev, shift } : prev;
	});
}

function openTrial(
	state: RolloutLedgerState,
	data: JsonObject,
): RolloutLedgerState {
	const deadlineAtMs = msOf(data.deadlineAt);
	const receipt = text(data.receipt);
	if (
		state.trial ||
		state.trials.has(receipt) ||
		deadlineAtMs === undefined ||
		!receipt
	)
		return state;
	return {
		...state,
		trials: new Map(state.trials).set(receipt, "open"),
		trial: {
			campId: text(data.campId),
			receipt,
			servingPlanId: text(data.servingPlanId),
			reducePlanId: text(data.reducePlanId),
			restorePlanId: text(data.restorePlanId),
			percent: num(data.percent) ?? 0,
			deadlineAtMs,
			restoring: false,
			acknowledged: new Set(),
		},
	};
}

function withTrial(
	state: RolloutLedgerState,
	data: JsonObject,
	update: (trial: OpenTrial) => OpenTrial,
): RolloutLedgerState {
	return state.trial?.receipt === text(data.receipt)
		? { ...state, trial: update(state.trial) }
		: state;
}

function closeTrial(
	state: RolloutLedgerState,
	outcome: "restored" | "superseded",
): RolloutLedgerState {
	const { trial, ...rest } = state;
	return trial
		? {
				...rest,
				...(outcome === "superseded" && { superseded: trial }),
				trials: new Map(state.trials).set(trial.receipt, outcome),
			}
		: state;
}

function step(
	state: RolloutLedgerState,
	event: EventEnvelope,
): RolloutLedgerState {
	const data = objectOf(jsonOf(event.data));
	if (!data) return { ...state, seq: event.seq };
	const atMs = msOf(data.at) ?? state.lastProgressAtMs;
	const campId = text(data.campId);
	const stageIndex = num(data.stageIndex) ?? 0;
	const next = ((): RolloutLedgerState => {
		switch (event.type) {
			case ROLLOUT_LEDGER.started:
				return { ...state, startedAtMs: atMs };
			case ROLLOUT_LEDGER.capacityReserved: {
				const capacity = new Map(state.capacity);
				capacity.set(campId, text(data.reservationId));
				return { ...state, capacity };
			}
			case ROLLOUT_LEDGER.shiftRequested: {
				const percent = num(data.percent) ?? 0;
				const shifted = applyShift(state, data, () => ({
					planId: text(data.planId),
					percent,
					requestedAtMs: atMs,
					observed: false,
				}));
				if (text(data.phase) === "rollback") return shifted;
				const exposure = new Map(shifted.exposure);
				exposure.set(campId, percent);
				return { ...shifted, exposure };
			}
			case ROLLOUT_LEDGER.shifted: {
				const acked = applyShift(state, data, (prev) =>
					prev
						? {
								...prev,
								acknowledged: {
									planId: text(data.planId),
									realized: text(data.realized),
									notes: strings(data.notes),
								},
							}
						: undefined,
				);
				if (text(data.phase) === "rollback" || text(data.realized) !== "none")
					return acked;
				const exposure = new Map(acked.exposure);
				exposure.set(campId, acked.observedExposure.get(campId) ?? 0);
				return { ...acked, exposure };
			}
			case ROLLOUT_LEDGER.trafficObserved: {
				const observed = applyShift(state, data, (prev) =>
					prev ? { ...prev, observed: true } : undefined,
				);
				if (text(data.phase) === "rollback") return observed;
				const percent =
					observed.stages.get(stageKey(campId, stageIndex))?.shift?.percent ??
					0;
				const observedExposure = new Map(observed.observedExposure);
				observedExposure.set(campId, percent);
				const serving = new Map(observed.serving);
				serving.set(campId, text(data.planId));
				return { ...observed, observedExposure, serving };
			}
			case ROLLOUT_LEDGER.verificationStarted:
				return withStage(state, campId, stageIndex, (prev) =>
					text(data.phase) === "idle"
						? { ...prev, idleVerificationId: text(data.verificationId) }
						: { ...prev, verificationId: text(data.verificationId) },
				);
			case ROLLOUT_LEDGER.stageVerified:
				return withStage(state, campId, stageIndex, (prev) =>
					text(data.phase) === "idle"
						? { ...prev, idleVerdict: verdictOf(data.verdict) }
						: { ...prev, verdict: verdictOf(data.verdict) },
				);
			case ROLLOUT_LEDGER.approvalRequested:
				return withStage(state, campId, stageIndex, (prev) => ({
					...prev,
					approvalRequestId: text(data.requestId),
				}));
			case ROLLOUT_LEDGER.held: {
				const hold = reasonOf(data.reason);
				return hold ? { ...state, hold } : state;
			}
			case ROLLOUT_LEDGER.released: {
				const { hold: _released, ...rest } = state;
				return rest;
			}
			case ROLLOUT_LEDGER.advanced:
				return withStage(state, campId, stageIndex, (prev) => ({
					...prev,
					advanced: true,
				}));
			case ROLLOUT_LEDGER.trialStarted:
				return openTrial(state, data);
			case ROLLOUT_LEDGER.trialShifted: {
				const phase = text(data.phase);
				const landed = ["full", "partial"].includes(text(data.realized));
				return phase === "reduce" || (phase === "restore" && landed)
					? withTrial(state, data, (trial) => ({
							...trial,
							acknowledged: new Set(trial.acknowledged).add(phase),
						}))
					: state;
			}
			case ROLLOUT_LEDGER.trialRestoring:
				return withTrial(state, data, (trial) => ({
					...trial,
					restoring: true,
				}));
			case ROLLOUT_LEDGER.trialVoided: {
				const receipt = text(data.receipt);
				return state.trials.has(receipt)
					? state
					: { ...state, trials: new Map(state.trials).set(receipt, "voided") };
			}
			case ROLLOUT_LEDGER.trialEnded: {
				const { trial } = state;
				if (trial?.receipt !== text(data.receipt)) return state;
				const serving = new Map(state.serving);
				serving.set(trial.campId, text(data.planId));
				return withStage(
					closeTrial({ ...state, serving }, "restored"),
					trial.campId,
					0,
					({ verificationId: _stale, ...stage }) => ({
						...stage,
						verifySinceMs: atMs,
					}),
				);
			}
			case ROLLOUT_LEDGER.rollbackStarted: {
				if (state.rollback) return state;
				const why =
					reasonOf(data.reason) ??
					create(ReasonRecordSchema, { code: "rollback-requested" });
				const { hold: _cleared, ...rest } = closeTrial(state, "superseded");
				return {
					...rest,
					rollback: {
						reason: why,
						startedAtMs: atMs,
						zero: new Map(),
						deltas: new Map(),
						settled: new Map(),
					},
				};
			}
			case ROLLOUT_LEDGER.rollbackDeltaOpened:
				return withRollback(state, (rollback) => {
					const deltaId = text(data.deltaId);
					if (deltaId === "") {
						const settled = new Map(rollback.settled);
						settled.set(campId, text(data.why) || "not-applied");
						return { ...rollback, settled };
					}
					const deltas = new Map(rollback.deltas);
					deltas.set(campId, deltaId);
					return { ...rollback, deltas };
				});
			case ROLLOUT_LEDGER.finished: {
				const status = text(data.status);
				if (
					status !== "promoted" &&
					status !== "rolled-back" &&
					status !== "failed"
				)
					return state;
				return {
					...state,
					finished: { status, reasons: reasonsOf(data.reasons) },
				};
			}
			default:
				return state;
		}
	})();
	return { ...next, lastProgressAtMs: atMs, seq: event.seq };
}

export function foldRollout(
	rolloutId: RolloutId,
	events: Iterable<EventEnvelope>,
): RolloutLedgerState | undefined {
	let state: RolloutLedgerState | undefined;
	for (const event of events) {
		if (event.type === CD_EVENTS.RolloutLowered) {
			const data = objectOf(jsonOf(event.data));
			if (!state && data) state = decodeLowered(data, rolloutId, event.seq);
			continue;
		}
		if (!CURRENT_FACTS.has(event.type))
			throw new UnsupportedRolloutEvent(event.streamId, event.seq, event.type);
		if (state) state = step(state, event);
	}
	return state;
}

export function asCamp(value: string): CampId {
	return value as CampId;
}

export function asVerification(value: string): VerificationId {
	return value as VerificationId;
}
