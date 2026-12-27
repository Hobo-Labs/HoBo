import { fromJson } from "@bufbuild/protobuf";
import {
	type CampConditionRecord,
	CampConditionType,
	CampStatusRecordSchema,
	ComplianceRecordSchema,
	ComplianceState,
	ConditionStatus,
	PromotionRecordSchema,
	PromotionState,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	SetRecordSchema,
	SignalSource,
} from "@hobo/cd-core";
import { DRIFT_CLASSES, type DriftFinding } from "@hobo/cd-core/reconcile";
import { PROMOTIONS_MAX_LIMIT } from "@hobo/cd-core/service";
import type { JsonObject, JsonValue } from "@hobo/core";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";
import { fields, text, timestamp, validLabel } from "./release-views.js";

const conditionTypes = {
	[CampConditionType.UNSPECIFIED]: undefined,
	[CampConditionType.READY]: "ready",
	[CampConditionType.REACHABLE]: "reachable",
	[CampConditionType.LEASED]: "leased",
	[CampConditionType.CREDENTIAL_VALID]: "credential_valid",
	[CampConditionType.CLAIMS_CONSISTENT]: "claims_consistent",
	[CampConditionType.POSTURE_COMPLIANT]: "posture_compliant",
} as const;
const conditionStatuses = {
	[ConditionStatus.UNSPECIFIED]: undefined,
	[ConditionStatus.TRUE]: "true",
	[ConditionStatus.FALSE]: "false",
	[ConditionStatus.UNKNOWN]: "unknown",
} as const;
const signalSources = {
	[SignalSource.UNSPECIFIED]: undefined,
	[SignalSource.STATION]: "station",
	[SignalSource.RECONCILER]: "reconciler",
	[SignalSource.HEALTH_SOURCE]: "health_source",
	[SignalSource.OPERATOR]: "operator",
} as const;
const complianceStates = {
	[ComplianceState.UNSPECIFIED]: undefined,
	[ComplianceState.COMPLIANT]: "compliant",
	[ComplianceState.NONCOMPLIANT]: "noncompliant",
	[ComplianceState.UNKNOWN]: "unknown",
	[ComplianceState.NOT_APPLICABLE]: "not_applicable",
} as const;
type Known<T> = Exclude<T[keyof T], undefined>;

export type CampCondition = Readonly<{
	type: Known<typeof conditionTypes>;
	status: Known<typeof conditionStatuses>;
	source: Known<typeof signalSources>;
	reason: string;
	since: string;
}>;
export type CampComplianceFinding = Readonly<{
	rule: string;
	resource: string;
	state: Known<typeof complianceStates>;
	severity: string;
	controls: readonly string[];
	observed: string;
	ownershipConflict: boolean;
}>;
export type CampGovernance = Readonly<{
	campId: string;
	drift:
		| Readonly<{ state: "unobserved" }>
		| Readonly<{
				state: "observed";
				observedAt: string;
				resources: readonly DriftFinding[];
		  }>;
	health: Readonly<{
		state: "healthy" | "unhealthy" | "unknown";
		conditions: readonly CampCondition[];
		failing: readonly CampCondition[];
	}>;
	compliance:
		| Readonly<{ state: "unevaluated" }>
		| Readonly<{
				state: Known<typeof complianceStates>;
				evaluatedAt: string;
				findings: readonly CampComplianceFinding[];
		  }>;
	pendingApprovals: Readonly<{
		complete: boolean;
		promotions: readonly Readonly<{
			promotionId: string;
			requestedAt: string;
			targetCampIds: readonly string[];
		}>[];
	}>;
	budget: Readonly<{ state: "unsupported" }>;
}>;

function ensure(valid: boolean): asserts valid {
	if (!valid) throw new TypeError("Invalid governance response");
}
function required<T>(value: T | undefined): T {
	ensure(value !== undefined);
	return value;
}

const driftFinding = (value: JsonValue): value is JsonObject & DriftFinding =>
	isJsonObject(value) &&
	fields(value, [
		"resource",
		"driftClass",
		"fields",
		"kind",
		"classification",
		"outputsHash",
	]) &&
	isJsonString(value.resource) &&
	value.resource !== "" &&
	[...DRIFT_CLASSES, "unknown"].some((name) => name === value.driftClass) &&
	isJsonArray(value.fields) &&
	value.fields.every(isJsonString) &&
	isJsonString(value.kind) &&
	isJsonString(value.classification) &&
	isJsonString(value.outputsHash);

function campDrift(value: JsonObject, campId: string): CampGovernance["drift"] {
	const { drift } = value;
	ensure(
		isJsonObject(drift) &&
			fields(drift, ["resources", "proposedDiff"]) &&
			isJsonArray(drift.resources) &&
			drift.resources.every(driftFinding) &&
			isJsonArray(drift.proposedDiff) &&
			drift.proposedDiff.every(driftFinding),
	);
	const { resources } = drift;
	if (value.observation === undefined) {
		ensure(resources.length === 0);
		return { state: "unobserved" };
	}
	const observation = fromJson(
		ReconcileObservationRecordSchema,
		value.observation,
	);
	const { observedAt, status, resources: inspected } = observation;
	ensure(observation.campId === campId && timestamp(observedAt));
	if (
		status === ReconcileStatus.UNSPECIFIED ||
		(!inspected.length &&
			(status === ReconcileStatus.CONVERGING ||
				status === ReconcileStatus.BLOCKED))
	)
		return { state: "unobserved" };
	return { state: "observed", observedAt, resources };
}

function campCondition(record: CampConditionRecord): CampCondition {
	const { reason, since } = record;
	ensure(since === "" || timestamp(since));
	return {
		type: required(conditionTypes[record.type]),
		status: required(conditionStatuses[record.status]),
		source: required(signalSources[record.source]),
		reason,
		since,
	};
}
function campHealth(
	value: JsonValue,
	campId: string,
): CampGovernance["health"] {
	const inventory = fromJson(CampStatusRecordSchema, value);
	ensure(inventory.campId === campId);
	const conditions = inventory.conditions.map(campCondition);
	const failing = conditions.filter(
		({ type, status }) => type !== "posture_compliant" && status === "false",
	);
	const reached = conditions.some(
		({ type, status }) => type === "reachable" && status === "true",
	);
	return {
		state: failing.length ? "unhealthy" : reached ? "healthy" : "unknown",
		conditions,
		failing,
	};
}

function campCompliance(
	value: JsonValue | undefined,
	campId: string,
): CampGovernance["compliance"] {
	ensure(isJsonArray(value));
	const latest = value
		.map((item) => {
			const record = fromJson(ComplianceRecordSchema, item);
			ensure(record.campId === campId && timestamp(record.evaluatedAt));
			return {
				candidate: record.candidate,
				state: required(complianceStates[record.state]),
				evaluatedAt: record.evaluatedAt,
				findings: record.findings.map((finding) => {
					ensure(text(finding.rule) && validLabel(finding.severity));
					return {
						rule: finding.rule,
						resource: finding.resource,
						state: required(complianceStates[finding.state]),
						severity: finding.severity,
						controls: finding.controls,
						observed: finding.observed,
						ownershipConflict: finding.ownershipConflict,
					};
				}),
			};
		})
		.filter(({ candidate }) => !candidate)
		.at(-1);
	if (!latest) return { state: "unevaluated" };
	const { state, evaluatedAt, findings } = latest;
	return { state, evaluatedAt, findings };
}

const beforeApproval: ReadonlySet<PromotionState> = new Set([
	PromotionState.QUEUED,
	PromotionState.RESOLVING,
	PromotionState.AWAITING_WINDOW,
]);

function pendingApprovals(
	value: JsonValue | undefined,
): CampGovernance["pendingApprovals"] {
	ensure(isJsonArray(value));
	const records = value.map((item) => {
		const record = fromJson(PromotionRecordSchema, item);
		ensure(
			record.promotionId !== "" &&
				PromotionState[record.state] !== undefined &&
				record.state !== PromotionState.UNSPECIFIED &&
				timestamp(record.requestedAt),
		);
		return record;
	});
	return {
		complete:
			records.length < PROMOTIONS_MAX_LIMIT &&
			!records.some(
				({ state, targetCampIds }) =>
					targetCampIds.length > 1 && beforeApproval.has(state),
			),
		promotions: records
			.filter(({ state }) => state === PromotionState.AWAITING_APPROVAL)
			.map(({ promotionId, requestedAt, targetCampIds }) => ({
				promotionId,
				requestedAt,
				targetCampIds,
			})),
	};
}

export function campGovernance(
	campId: string,
	status: JsonObject & { inventory: JsonValue },
	compliance: JsonValue | undefined,
	promotions: JsonValue | undefined,
): CampGovernance | undefined {
	try {
		ensure(
			status.campId === campId &&
				(status.current === undefined ||
					fromJson(SetRecordSchema, status.current).campId === campId),
		);
		return {
			campId,
			drift: campDrift(status, campId),
			health: campHealth(status.inventory, campId),
			compliance: campCompliance(compliance, campId),
			pendingApprovals: pendingApprovals(promotions),
			budget: { state: "unsupported" },
		};
	} catch {
		return;
	}
}
