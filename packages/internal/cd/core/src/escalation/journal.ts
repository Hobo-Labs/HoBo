import type { EventEnvelope } from "@hobo/core";
import {
	parseEscalationAnswered,
	parseEscalationDeadlineMissed,
	parseEscalationExhausted,
	parseEscalationOpened,
	parseEscalationPageAccepted,
	parseEscalationPageAttempted,
	parseEscalationPageDelivered,
	parseEscalationPageRejected,
} from "../_generated/cue/escalation/parse.js";
import type {
	EscalationAnswered,
	EscalationDeadlineMissed,
	EscalationExhausted,
	EscalationOpened,
	EscalationPageAccepted,
	EscalationPageAttempted,
	EscalationPageDelivered,
	EscalationPageRejected,
} from "../_generated/cue/escalation/types.js";
import { canonicalJson, sha256Hex } from "../promotion/journal.js";

export const ESCALATION_EVENTS = Object.freeze({
	opened: "escalation.Opened",
	attempted: "escalation.PageAttempted",
	accepted: "escalation.PageAccepted",
	rejected: "escalation.PageRejected",
	delivered: "escalation.PageDelivered",
	missed: "escalation.DeadlineMissed",
	answered: "escalation.Answered",
	exhausted: "escalation.Exhausted",
} as const);

export type EscalationFact =
	| Readonly<{ type: "escalation.Opened"; data: EscalationOpened }>
	| Readonly<{
			type: "escalation.PageAttempted";
			data: EscalationPageAttempted;
	  }>
	| Readonly<{ type: "escalation.PageAccepted"; data: EscalationPageAccepted }>
	| Readonly<{ type: "escalation.PageRejected"; data: EscalationPageRejected }>
	| Readonly<{
			type: "escalation.PageDelivered";
			data: EscalationPageDelivered;
	  }>
	| Readonly<{
			type: "escalation.DeadlineMissed";
			data: EscalationDeadlineMissed;
	  }>
	| Readonly<{ type: "escalation.Answered"; data: EscalationAnswered }>
	| Readonly<{ type: "escalation.Exhausted"; data: EscalationExhausted }>;

export type EscalationPage = Readonly<{
	attempt: EscalationPageAttempted;
	accepted?: EscalationPageAccepted;
	rejected?: EscalationPageRejected;
	missed?: EscalationDeadlineMissed;
	deliveries: readonly EscalationPageDelivered[];
}>;

export type EscalationState = Readonly<{
	escalationId: string;
	revision: number;
	opened: EscalationOpened;
	pages: readonly EscalationPage[];
	answered?: EscalationAnswered;
	exhausted?: EscalationExhausted;
}>;

export function escalationStream(tenant: string, incidentId: string): string {
	return `cd-escalation-${sha256Hex(canonicalJson({ tenant, incidentId }))}`;
}

export function parseFact({
	type,
	data,
}: Pick<EventEnvelope, "type" | "data">): EscalationFact | undefined {
	switch (type) {
		case ESCALATION_EVENTS.opened:
			return { type, data: parseEscalationOpened(data) };
		case ESCALATION_EVENTS.attempted:
			return { type, data: parseEscalationPageAttempted(data) };
		case ESCALATION_EVENTS.accepted:
			return { type, data: parseEscalationPageAccepted(data) };
		case ESCALATION_EVENTS.rejected:
			return { type, data: parseEscalationPageRejected(data) };
		case ESCALATION_EVENTS.delivered:
			return { type, data: parseEscalationPageDelivered(data) };
		case ESCALATION_EVENTS.missed:
			return { type, data: parseEscalationDeadlineMissed(data) };
		case ESCALATION_EVENTS.answered:
			return { type, data: parseEscalationAnswered(data) };
		case ESCALATION_EVENTS.exhausted:
			return { type, data: parseEscalationExhausted(data) };
		default:
			return undefined;
	}
}

export function factKey(fact: EscalationFact): string {
	switch (fact.type) {
		case ESCALATION_EVENTS.opened:
		case ESCALATION_EVENTS.answered:
		case ESCALATION_EVENTS.exhausted:
			return fact.type;
		case ESCALATION_EVENTS.delivered:
			return `${fact.type}:${fact.data.receiptId}`;
		default:
			return `${fact.type}:${fact.data.step}`;
	}
}

function withPage(
	state: EscalationState,
	step: number,
	change: (page: EscalationPage) => EscalationPage,
): EscalationState {
	return {
		...state,
		pages: state.pages.map((page) =>
			page.attempt.step === step ? change(page) : page,
		),
	};
}

function apply(state: EscalationState, fact: EscalationFact): EscalationState {
	switch (fact.type) {
		case ESCALATION_EVENTS.opened:
			return state;
		case ESCALATION_EVENTS.attempted:
			return {
				...state,
				pages: [...state.pages, { attempt: fact.data, deliveries: [] }],
			};
		case ESCALATION_EVENTS.accepted:
			return withPage(state, fact.data.step, (page) => ({
				...page,
				accepted: fact.data,
			}));
		case ESCALATION_EVENTS.rejected:
			return withPage(state, fact.data.step, (page) => ({
				...page,
				rejected: fact.data,
			}));
		case ESCALATION_EVENTS.delivered:
			return withPage(state, fact.data.step, (page) => ({
				...page,
				deliveries: [...page.deliveries, fact.data],
			}));
		case ESCALATION_EVENTS.missed:
			return withPage(state, fact.data.step, (page) => ({
				...page,
				missed: fact.data,
			}));
		case ESCALATION_EVENTS.answered:
			return { ...state, answered: fact.data };
		case ESCALATION_EVENTS.exhausted:
			return { ...state, exhausted: fact.data };
	}
}

export function foldEscalation(
	escalationId: string,
	events: readonly EventEnvelope[],
): EscalationState | undefined {
	let state: EscalationState | undefined;
	for (const event of events) {
		const fact = parseFact(event);
		if (fact?.type === ESCALATION_EVENTS.opened && state === undefined)
			state = {
				escalationId,
				revision: event.seq,
				opened: fact.data,
				pages: [],
			};
		else if (fact !== undefined && state !== undefined)
			state = apply(state, fact);
		if (state !== undefined) state = { ...state, revision: event.seq };
	}
	return state;
}
