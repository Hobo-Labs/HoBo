import { create } from "@bufbuild/protobuf";
import type { EventEnvelope } from "@hobo/core";
import {
	type DepartureAction,
	type FanoutRecord,
	FanoutState,
	type FanoutStatusRecord,
	FanoutStatusRecordSchema,
	type PlacementDecisionRecord,
	type ReasonRecord,
} from "../_generated/cd_pb.js";
import { CD_EVENTS } from "../events.js";
import {
	parseDeparted,
	parseHalted,
	parseProgressed,
	parseResumed,
	parseStarted,
	parseStatusFact,
} from "./facts.js";
import { iso } from "./journal.js";
import { type FanoutPlan, parseFanoutPlan } from "./policy.js";
import { type SlotState, schedule } from "./schedule.js";

export type Slot = {
	readonly campId: string;
	state: SlotState;
	promotionId: string;
	requestedAtMs: number;
	catchUp: boolean;
	rolledBack: boolean;
	rollback: Readonly<{ id: string; attempts: number; atMs: number }>;
	reasons: readonly ReasonRecord[];
};

export type FanoutView = {
	readonly fanoutId: string;
	readonly pipeline: string;
	readonly node: string;
	readonly buildId: string;
	readonly decision: PlacementDecisionRecord;
	readonly fanout: FanoutRecord;
	readonly plan: FanoutPlan;
	readonly departure: DepartureAction;
	readonly windows: readonly string[];
	readonly departing: readonly string[];
	readonly startedAtMs: number;
	readonly trigger: EventEnvelope;
	state: FanoutState;
	slots: Map<string, Slot>;
	baseline: number;
	supersedeRequested: boolean;
	completed: boolean;
	departed: Set<string>;
	reasons: ReasonRecord[];
	updatedAtMs: number;
	seq: number;
};

const NO_ROLLBACK = Object.freeze({ id: "", attempts: 0, atMs: 0 });

const TERMINAL: ReadonlySet<FanoutState> = new Set([
	FanoutState.ROLLED_BACK,
	FanoutState.SUPERSEDED,
]);

export function isTerminal(view: FanoutView): boolean {
	return TERMINAL.has(view.state);
}

export function isActive(view: FanoutView): boolean {
	return (
		!view.completed &&
		(view.state === FanoutState.RUNNING || view.state === FanoutState.HALTED)
	);
}

function begin(event: EventEnvelope): FanoutView | undefined {
	const started = parseStarted(event.data);
	if (started === undefined) return undefined;
	const plan = parseFanoutPlan({
		pipeline: started.pipeline,
		node: started.node,
		decision: started.decision,
		fanout: started.fanout,
	});
	if (!plan.ok) return undefined;
	const slots = new Map<string, Slot>();
	for (const campId of plan.value.campIds)
		slots.set(campId, {
			campId,
			state: "pending",
			promotionId: "",
			requestedAtMs: 0,
			catchUp: false,
			rolledBack: false,
			rollback: NO_ROLLBACK,
			reasons: [],
		});
	return {
		fanoutId: started.fanoutId,
		pipeline: started.pipeline,
		node: started.node,
		buildId: started.buildId,
		decision: started.decision,
		fanout: started.fanout,
		plan: plan.value,
		departure: started.departure,
		windows: started.windows,
		departing: started.departing,
		startedAtMs: started.atMs,
		trigger: event,
		state: FanoutState.RUNNING,
		slots,
		baseline: 0,
		supersedeRequested: false,
		completed: false,
		departed: new Set(),
		reasons: [],
		updatedAtMs: started.atMs,
		seq: event.seq,
	};
}

export function apply<T>(
	view: FanoutView,
	type: string,
	data: T,
	seq: number,
): void {
	view.seq = seq;
	switch (type) {
		case CD_EVENTS.FanoutProgressed: {
			const fact = parseProgressed(data);
			if (fact === undefined) return;
			view.updatedAtMs = Math.max(view.updatedAtMs, fact.atMs);
			if (fact.outcome === "supersede-requested") {
				view.supersedeRequested = true;
				return;
			}
			const slot = view.slots.get(fact.campId);
			if (slot === undefined) return;
			switch (fact.outcome) {
				case "requested":
					slot.state = "in-flight";
					slot.requestedAtMs = fact.atMs;
					slot.promotionId = fact.promotionId;
					slot.catchUp = fact.catchUp;
					slot.rolledBack = false;
					slot.rollback = { ...slot.rollback, id: "" };
					break;
				case "bound":
					slot.promotionId = fact.promotionId;
					if (fact.reasons.length > 0) slot.reasons = fact.reasons;
					return;
				case "rollback-requested":
					slot.rollback = {
						id: fact.promotionId,
						attempts: slot.rollback.attempts + 1,
						atMs: fact.atMs,
					};
					return;
				case "rolled-back":
					slot.rolledBack = true;
					if (fact.reasons.length > 0) slot.reasons = fact.reasons;
					return;
				default:
					slot.state = fact.outcome;
			}
			slot.reasons = fact.reasons;
			return;
		}
		case CD_EVENTS.FanoutHalted: {
			const fact = parseHalted(data);
			if (fact === undefined) return;
			view.state = FanoutState.HALTED;
			view.reasons = [fact.reason];
			view.updatedAtMs = Math.max(view.updatedAtMs, fact.atMs);
			return;
		}
		case CD_EVENTS.FanoutResumed: {
			const fact = parseResumed(data);
			if (fact === undefined) return;
			view.state = FanoutState.RUNNING;
			view.baseline = fact.baseline;
			view.reasons = [];
			view.updatedAtMs = Math.max(view.updatedAtMs, fact.atMs);
			return;
		}
		case CD_EVENTS.FanoutCompleted: {
			const fact = parseStatusFact(data);
			view.state = fact.status?.state ?? FanoutState.COMPLETED;
			view.completed = true;
			view.reasons = [...fact.reasons];
			view.updatedAtMs = Math.max(view.updatedAtMs, fact.atMs);
			return;
		}
		case CD_EVENTS.FanoutRolledBack: {
			const fact = parseStatusFact(data);
			view.state = FanoutState.ROLLED_BACK;
			for (const campId of fact.campIds) {
				const slot = view.slots.get(campId);
				if (slot !== undefined) slot.rolledBack = true;
			}
			view.reasons = [...fact.reasons];
			view.updatedAtMs = Math.max(view.updatedAtMs, fact.atMs);
			return;
		}
		case CD_EVENTS.CampDeparted: {
			const fact = parseDeparted(data);
			if (fact !== undefined) view.departed.add(fact.campId);
			return;
		}
		default:
			return;
	}
}

export function fold(events: readonly EventEnvelope[]): FanoutView | undefined {
	const first = events[0];
	if (first === undefined || first.type !== CD_EVENTS.FanoutStarted)
		return undefined;
	const view = begin(first);
	if (view === undefined) return undefined;
	for (const event of events.slice(1))
		apply(view, event.type, event.data, event.seq);
	return view;
}

export function campsIn(view: FanoutView, state: Slot["state"]): string[] {
	return view.plan.campIds.filter(
		(campId) => view.slots.get(campId)?.state === state,
	);
}

export function statusOf(view: FanoutView): FanoutStatusRecord {
	const plan = schedule(view.plan, view.slots, {
		halted: view.state !== FanoutState.RUNNING,
		catchUp: false,
	});
	return create(FanoutStatusRecordSchema, {
		fanoutId: view.fanoutId,
		pipeline: view.pipeline,
		node: view.node,
		buildId: view.buildId,
		decisionId: view.decision.decisionId,
		state: view.state,
		groupIndex: plan.groupIndex,
		pending: campsIn(view, "pending"),
		inFlight: campsIn(view, "in-flight"),
		succeeded: campsIn(view, "succeeded"),
		failed: campsIn(view, "failed"),
		deferred: campsIn(view, "deferred"),
		reasons: [
			...view.reasons,
			...view.plan.campIds.flatMap((campId) => {
				const slot = view.slots.get(campId);
				return slot?.state === "failed" ? slot.reasons : [];
			}),
		],
		updatedAt: iso(view.updatedAtMs),
	});
}
