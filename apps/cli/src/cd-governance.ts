import { createHash } from "node:crypto";
import {
	CampConditionType,
	type CampId,
	type CampStatusRecord,
	CD_STREAMS,
	type CdContext,
	type ComplianceRecord,
	ComplianceState,
	ConditionStatus,
	type ContinuousDelivery,
	type PromotionRecord,
	PromotionState,
	type ReconcileObservationRecord,
	ReconcileStatus,
} from "@hobo/cd-core";
import { foldPromotion, STEP } from "@hobo/cd-core/promotion";
import { driftFindings, driftFingerprint } from "@hobo/cd-core/reconcile";
import { foldCampStatus } from "@hobo/cd-core/sets";
import {
	type DurableEventStore,
	isEventStoreOptimisticConflict,
	readJournal,
} from "@hobo/core";
import type { GovernanceHost } from "@hobo/mcp";
import {
	checkCdGovernanceProposal,
	parseCdGovernanceProposal,
} from "./_generated/cue/hobo/parse.js";
import type { CdGovernanceProposal } from "./_generated/cue/hobo/types.js";

const APPEND_ATTEMPTS = 5;
const PROPOSED = "governance.FindingProposed";
const streamOf = (camp: CampId) => `cd-governance-${camp}`;

export type GovernanceState = Pick<
	GovernanceHost,
	"observedAtMs" | "drift" | "health" | "compliance" | "approvals"
>;

export type RecordedProposals = Readonly<{
	proposals: readonly CdGovernanceProposal[];
	unreadableProposals?: number;
}>;

export interface CdGovernance {
	readonly tenant: string;
	read(camp: CampId): Promise<GovernanceState>;
	propose(camp: CampId, proposal: CdGovernanceProposal): Promise<boolean>;
	proposals(camp: CampId): Promise<RecordedProposals>;
}

function occurrenceOf(...parts: readonly unknown[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function lastRun<T extends object>(
	records: readonly T[],
	conditionOf: (record: T) => string,
): Readonly<{ condition: string; first: T; latest: T }> | undefined {
	const latest = records.at(-1);
	if (latest === undefined) return undefined;
	const condition = conditionOf(latest);
	let first = latest;
	for (const record of [...records].reverse()) {
		if (conditionOf(record) !== condition) break;
		first = record;
	}
	return { condition, first, latest };
}

function inspected({ status, resources }: ReconcileObservationRecord): boolean {
	return (
		status !== ReconcileStatus.UNSPECIFIED &&
		(resources.length > 0 ||
			(status !== ReconcileStatus.CONVERGING &&
				status !== ReconcileStatus.BLOCKED))
	);
}

async function driftOf(store: DurableEventStore, tenant: string, camp: CampId) {
	const streamId = CD_STREAMS.campStatus(camp);
	const uninspected = new Set<string>();
	const observations = [];
	let fence = 0n;
	let settled = false;
	for await (const { position, event } of readJournal(store, {
		filter: { streamId },
		tenant,
	})) {
		const observation =
			event.streamId === streamId ? foldCampStatus([event]) : undefined;
		if (!observation) continue;
		if (!inspected(observation)) uninspected.add(position.toString());
		const token = BigInt(observation.fenceToken);
		if (token < fence) continue;
		fence = token;
		settled = inspected(observation);
		if (settled) observations.push(observation);
	}
	const run = lastRun(observations, (observation) => {
		const findings = driftFindings(observation);
		return findings.length
			? driftFingerprint(observation.setId, findings)
			: "converged";
	});
	return {
		uninspected,
		drift:
			settled && run
				? {
						resources: driftFindings(run.latest),
						occurrence: occurrenceOf(run.condition, run.first.observedAt),
					}
				: undefined,
	};
}

const violationsOf = ({ findings }: ComplianceRecord) =>
	findings.filter(({ state }) => state === ComplianceState.NONCOMPLIANT);

function complianceOf(
	records: readonly ComplianceRecord[],
	uninspected: ReadonlySet<string>,
) {
	const enforced = records.filter((record) => !record.candidate);
	const decided = enforced.filter(
		({ state, observationPosition }) =>
			state !== ComplianceState.UNSPECIFIED &&
			state !== ComplianceState.UNKNOWN &&
			!(
				state === ComplianceState.NOT_APPLICABLE &&
				uninspected.has(observationPosition)
			),
	);
	const run = lastRun(decided, (record) =>
		JSON.stringify([
			record.state,
			violationsOf(record)
				.map(({ rule, resource }) => JSON.stringify([rule, resource]))
				.sort(),
		]),
	);
	if (!run || enforced.at(-1) !== run.latest) return undefined;
	return {
		state: ComplianceState[run.latest.state].toLowerCase(),
		findings: violationsOf(run.latest),
		occurrence: occurrenceOf(run.condition, run.first.evaluatedAt),
	};
}

const FINISHED: ReadonlySet<PromotionState> = new Set([
	PromotionState.PROMOTED,
	PromotionState.REJECTED,
	PromotionState.FAILED,
	PromotionState.ROLLED_BACK,
	PromotionState.SUPERSEDED,
]);

async function approvalsOf(
	store: DurableEventStore,
	promotions: readonly PromotionRecord[],
	camp: CampId,
) {
	const pending = [];
	for (const { promotionId, state } of promotions) {
		if (FINISHED.has(state)) continue;
		const events = [];
		for await (const event of store.read(CD_STREAMS.promotion(promotionId)))
			events.push(event);
		const progress = foldPromotion(promotionId, events)?.camps.get(camp);
		const requested = progress?.steps.get(STEP.approvalRequested);
		if (
			!progress ||
			!requested ||
			progress.terminal !== undefined ||
			progress.steps.has(STEP.approved) ||
			progress.steps.has(STEP.approvalDenied) ||
			progress.steps.has(STEP.failed)
		)
			continue;
		pending.push({
			status: "pending",
			requestId: promotionId,
			requestedAtMs: requested.atMs,
		});
	}
	return pending;
}

function campHealth(status: CampStatusRecord) {
	const conditions = status.conditions.filter(
		({ type }) => type !== CampConditionType.POSTURE_COMPLIANT,
	);
	const failing = conditions.filter(
		(condition) => condition.status === ConditionStatus.FALSE,
	);
	const reached = conditions.some(
		(condition) =>
			condition.type === CampConditionType.REACHABLE &&
			condition.status === ConditionStatus.TRUE,
	);
	return {
		health: failing.length ? "unhealthy" : reached ? "healthy" : "unknown",
		occurrence: occurrenceOf(
			failing
				.map(({ type, source, since }) => JSON.stringify([type, source, since]))
				.sort(),
		),
	};
}

export function createCdGovernance(
	deps: Readonly<{
		cd: Pick<ContinuousDelivery, "inventory" | "posture" | "promotions">;
		store: DurableEventStore;
		ctx: CdContext;
	}>,
): CdGovernance {
	const { cd, store, ctx } = deps;
	return Object.freeze({
		tenant: ctx.tenant,
		async read(camp: CampId): Promise<GovernanceState> {
			const [{ drift, uninspected }, status, compliance, promotions] =
				await Promise.all([
					driftOf(store, ctx.tenant, camp),
					cd.inventory.status(camp),
					cd.posture.compliance(camp),
					cd.promotions.list({ campId: camp }),
				]);
			if (!status) throw new Error(`The CD journal has no Camp ${camp}`);
			const health = campHealth(status);
			const posture = complianceOf(compliance, uninspected);
			const approvals = await approvalsOf(store, promotions, camp);
			return {
				observedAtMs: ctx.now(),
				drift: async () => drift,
				health: async () => health,
				compliance: async () => posture,
				approvals: async () => approvals,
			};
		},
		async propose(camp: CampId, proposal: CdGovernanceProposal) {
			const data = parseCdGovernanceProposal(proposal);
			for (let attempt = 1; ; attempt += 1) {
				let expectedSeq = 0;
				for await (const event of store.read(streamOf(camp)))
					expectedSeq = event.seq;
				try {
					const { appended, deduped } = await store.append(
						streamOf(camp),
						[{ type: PROPOSED, data, meta: { idempotencyKey: data.id } }],
						{ expectedSeq, actor: ctx.principal, tenant: ctx.tenant },
					);
					if (!appended.length && !deduped.length)
						throw new Error("The governance proposal was not recorded");
					return appended.length > 0;
				} catch (error) {
					if (
						attempt === APPEND_ATTEMPTS ||
						!(error instanceof Error) ||
						!isEventStoreOptimisticConflict(error)
					)
						throw error;
				}
			}
		},
		async proposals(camp: CampId) {
			const proposals: CdGovernanceProposal[] = [];
			let unreadable = 0;
			for await (const event of store.read(streamOf(camp))) {
				if (event.type !== PROPOSED || event.tenant !== ctx.tenant) continue;
				const checked = checkCdGovernanceProposal(event.data);
				if (checked.ok) proposals.push(checked.value);
				else unreadable += 1;
			}
			return {
				proposals,
				...(unreadable ? { unreadableProposals: unreadable } : undefined),
			};
		},
	});
}
