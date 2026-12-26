import {
	type ObligationRecord,
	type ObligationStanding,
	obligationStanding,
} from "@hobo/contracts";
import { type EventPosition, isEventStoreOptimisticConflict } from "@hobo/core";
import type { EscalationPolicy } from "../_generated/cue/escalation/types.js";
import { readJournal } from "../journal.js";
import type { CdBase, CdContext, TelemetrySink } from "../ports.js";
import {
	emitMetric,
	iso,
	readStream,
	toJsonValue,
} from "../promotion/journal.js";
import { EscalationError } from "./errors.js";
import {
	ESCALATION_EVENTS,
	type EscalationFact,
	type EscalationPage,
	type EscalationState,
	escalationStream,
	factKey,
	foldEscalation,
	parseFact,
} from "./journal.js";
import type { PageObservation, PageReceiver, RotationSource } from "./ports.js";

export const ESCALATION_METRICS = Object.freeze({
	facts: "hobo.cd.escalation.facts",
	failures: "hobo.cd.escalation.failures",
});

export const ESCALATION_POLL_MS = 15_000;
export const ESCALATION_LATE_ANSWER_MS = 86_400_000;

const MAX_CONCURRENT_ADVANCES = 4;

export type Incident = Readonly<{
	incidentId: string;
	title: string;
	details?: string;
}>;

export interface Escalations {
	open(
		incident: Incident,
		policy: EscalationPolicy,
		ctx: CdContext,
	): Promise<EscalationState>;
	get(
		incidentId: string,
		ctx: Pick<CdContext, "tenant">,
	): Promise<EscalationState | undefined>;
	tick(ctx: CdContext): Promise<void>;
}

export type EscalationDeps = Pick<CdBase, "store"> &
	Readonly<{
		rotation: RotationSource;
		receiver: PageReceiver;
		telemetry?: TelemetrySink;
		pollMs?: number;
	}>;

type Next =
	| Readonly<{ kind: "page"; responderId: string; round: number }>
	| Readonly<{ kind: "wait" }>
	| Readonly<{ kind: "exhausted" }>;

export function pageObligation(
	state: EscalationState,
	page: EscalationPage,
): ObligationRecord {
	const record: ObligationRecord = {
		id: `obl:page:${state.escalationId}:${page.attempt.step}`,
		kind: "page-acknowledgement",
		satisfied: state.answered !== undefined,
	};
	if (page.accepted) record.deadline = iso(page.accepted.deadlineAtMs);
	return record;
}

function standingOf(
	state: EscalationState,
	page: EscalationPage,
	nowMs: number,
): ObligationStanding {
	return obligationStanding(pageObligation(state, page), nowMs);
}

function openPage(state: EscalationState): EscalationPage | undefined {
	const page = state.pages.at(-1);
	return page && !page.rejected && !page.missed ? page : undefined;
}

function isClosed(state: EscalationState, nowMs: number): boolean {
	return (
		state.answered !== undefined ||
		(state.exhausted !== undefined &&
			nowMs >= state.exhausted.exhaustedAtMs + ESCALATION_LATE_ANSWER_MS)
	);
}

function pageRefs(state: EscalationState): readonly string[] {
	return [
		...new Set(state.pages.flatMap((page) => page.accepted?.pageRef ?? [])),
	];
}

function deliveredStep(
	state: EscalationState,
	pageRef: string,
	responderId: string,
	deliveredAtMs: number,
): number | undefined {
	const sent = state.pages.filter((page) => page.accepted?.pageRef === pageRef);
	const own = sent.filter((page) => page.attempt.responderId === responderId);
	const pool = own.length > 0 ? own : sent;
	const sentBefore = pool.filter(
		(page) =>
			Math.floor(page.attempt.attemptedAtMs / 1000) * 1000 <= deliveredAtMs,
	);
	const page = sentBefore.at(-1) ?? pool[0];
	return page?.attempt.step;
}

export function createEscalations(d: EscalationDeps): Escalations {
	const pollMs = d.pollMs ?? ESCALATION_POLL_MS;
	const open = new Map<string, Map<string, number>>();
	const cursors = new Map<string, EventPosition>();

	async function load(
		escalationId: string,
	): Promise<EscalationState | undefined> {
		return foldEscalation(
			escalationId,
			await readStream(d.store, escalationId),
		);
	}

	async function append(
		escalationId: string,
		revision: number,
		fact: EscalationFact,
		ctx: CdContext,
	): Promise<void> {
		parseFact(fact);
		const data = toJsonValue(fact.data);
		try {
			const result = await d.store.append(
				escalationId,
				[
					{
						type: fact.type,
						data,
						meta: { idempotencyKey: factKey(fact) },
					},
				],
				{ expectedSeq: revision, actor: ctx.principal, tenant: ctx.tenant },
			);
			if (result.appended.length === 0) return;
		} catch (error) {
			if (error instanceof Error && isEventStoreOptimisticConflict(error))
				return;
			throw error;
		}
		if (d.telemetry)
			await emitMetric(d.telemetry, {
				name: ESCALATION_METRICS.facts,
				atMs: ctx.now(),
				attributes: { fact: fact.type },
			});
	}

	async function next(state: EscalationState, ctx: CdContext): Promise<Next> {
		const { incidentId, policy } = state.opened;
		const last = state.pages.at(-1);
		const firstAccepted = state.pages.findIndex((page) => page.accepted);
		const counted =
			firstAccepted < 0 ? state.pages : state.pages.slice(firstAccepted);
		const round = last?.attempt.round ?? 1;
		const responders = [
			...(await d.rotation.onCall(
				{ rotationId: policy.rotationId, atMs: ctx.now() },
				ctx,
			)),
		].sort(
			(a, b) =>
				a.level - b.level ||
				(a.responderId < b.responderId
					? -1
					: a.responderId > b.responderId
						? 1
						: 0),
		);
		const paged = new Set(
			counted
				.filter((page) => page.attempt.round === round)
				.map((page) => page.attempt.responderId),
		);
		const fresh = responders.find(
			(responder) => !paged.has(responder.responderId),
		);
		if (fresh) return { kind: "page", responderId: fresh.responderId, round };
		const undelivered = last !== undefined && firstAccepted < 0;
		if (!undelivered && last && round >= policy.maxRounds)
			return { kind: "exhausted" };
		if (
			last?.rejected &&
			ctx.now() < last.rejected.rejectedAtMs + policy.ackTimeoutMs
		) {
			if (!undelivered) return { kind: "wait" };
			throw new EscalationError(
				"escalation-undeliverable",
				`the receiver rejected every responder for ${incidentId}: ${last.rejected.code}`,
			);
		}
		const lastStep = (responderId: string) =>
			Math.max(
				0,
				...state.pages
					.filter((page) => page.attempt.responderId === responderId)
					.map((page) => page.attempt.step),
			);
		const first = undelivered
			? [...responders].sort(
					(a, b) => lastStep(a.responderId) - lastStep(b.responderId),
				)[0]
			: responders[0];
		if (!first)
			throw new EscalationError(
				"escalation-no-responder",
				`rotation ${policy.rotationId} has nobody on call for ${incidentId}`,
			);
		return {
			kind: "page",
			responderId: first.responderId,
			round: undelivered ? round : round + 1,
		};
	}

	async function send(
		state: EscalationState,
		page: EscalationPage,
		ctx: CdContext,
	): Promise<EscalationFact> {
		const { incidentId, title, details, policy } = state.opened;
		const { step, responderId } = page.attempt;
		const previous = state.pages.filter((item) => item.accepted).at(-1);
		const pageRef = previous?.accepted?.pageRef;
		const outcome = await d.receiver.page(
			{
				escalationId: state.escalationId,
				idempotencyKey: `${state.escalationId}:${step}`,
				step,
				responderId,
				title,
				...(details === undefined ? undefined : { details }),
				...(previous
					? { previousResponderId: previous.attempt.responderId }
					: undefined),
				...(pageRef === undefined ? undefined : { pageRef }),
			},
			ctx,
		);
		const atMs = ctx.now();
		if (outcome.status === "rejected")
			return {
				type: ESCALATION_EVENTS.rejected,
				data: { incidentId, step, code: outcome.code, rejectedAtMs: atMs },
			};
		return {
			type: ESCALATION_EVENTS.accepted,
			data: {
				incidentId,
				step,
				pageRef: outcome.pageRef,
				acceptedAtMs: atMs,
				deadlineAtMs: atMs + policy.ackTimeoutMs,
			},
		};
	}

	function observedFacts(
		state: EscalationState,
		pageRef: string,
		observation: PageObservation,
	): readonly EscalationFact[] {
		const { incidentId } = state.opened;
		const known = new Set(
			state.pages.flatMap((page) =>
				page.deliveries.map((delivery) => delivery.receiptId),
			),
		);
		const facts: EscalationFact[] = [];
		for (const receipt of observation.deliveries) {
			if (known.has(receipt.receiptId)) continue;
			const step = deliveredStep(
				state,
				pageRef,
				receipt.responderId,
				receipt.deliveredAtMs,
			);
			if (step === undefined) continue;
			known.add(receipt.receiptId);
			facts.push({
				type: ESCALATION_EVENTS.delivered,
				data: {
					incidentId,
					step,
					receiptId: receipt.receiptId,
					responderId: receipt.responderId,
					deliveredAtMs: receipt.deliveredAtMs,
				},
			});
		}
		if (observation.decision)
			facts.push({
				type: ESCALATION_EVENTS.answered,
				data: { incidentId, ...observation.decision },
			});
		return facts;
	}

	async function observe(
		state: EscalationState,
		ctx: CdContext,
	): Promise<void> {
		const refs = pageRefs(state);
		const results = await Promise.allSettled(
			refs.map(async (pageRef) =>
				observedFacts(
					state,
					pageRef,
					await d.receiver.observe({ pageRef }, ctx),
				),
			),
		);
		await record(
			state.escalationId,
			results.flatMap((result) =>
				result.status === "fulfilled" ? result.value : [],
			),
			ctx,
		);
		const failed = results.find((result) => result.status === "rejected");
		if (failed?.status === "rejected") throw failed.reason;
	}

	async function record(
		escalationId: string,
		facts: readonly EscalationFact[],
		ctx: CdContext,
	): Promise<void> {
		for (const fact of facts) {
			const state = await load(escalationId);
			if (!state || state.answered) return;
			await append(escalationId, state.revision, fact, ctx);
		}
	}

	async function advance(
		escalationId: string,
		ctx: CdContext,
	): Promise<EscalationState | undefined> {
		let observed = false;
		let failure: unknown;
		for (;;) {
			ctx.signal?.throwIfAborted();
			const state = await load(escalationId);
			if (!state || isClosed(state, ctx.now())) return state;
			if (!observed) {
				observed = true;
				if (pageRefs(state).length > 0) {
					await observe(state, ctx).catch((error) => {
						failure = error;
					});
					continue;
				}
			}
			const { incidentId } = state.opened;
			const page = openPage(state);
			let fact: EscalationFact | undefined;
			if (state.exhausted) fact = undefined;
			else if (!page) {
				const step = (state.pages.at(-1)?.attempt.step ?? 0) + 1;
				const choice = await next(state, ctx);
				if (choice.kind === "page")
					fact = {
						type: ESCALATION_EVENTS.attempted,
						data: {
							incidentId,
							step,
							round: choice.round,
							responderId: choice.responderId,
							attemptedAtMs: ctx.now(),
						},
					};
				else if (choice.kind === "exhausted")
					fact = {
						type: ESCALATION_EVENTS.exhausted,
						data: { incidentId, step: step - 1, exhaustedAtMs: ctx.now() },
					};
			} else if (!page.accepted) fact = await send(state, page, ctx);
			else if (standingOf(state, page, ctx.now()) === "overdue")
				fact = {
					type: ESCALATION_EVENTS.missed,
					data: {
						incidentId,
						step: page.attempt.step,
						missedAtMs: ctx.now(),
					},
				};
			if (fact === undefined) {
				if (failure !== undefined) throw failure;
				return state;
			}
			await append(escalationId, state.revision, fact, ctx);
		}
	}

	function openIn(tenant: string): Map<string, number> {
		const known = open.get(tenant) ?? new Map<string, number>();
		open.set(tenant, known);
		return known;
	}

	async function advanceDue(
		escalationId: string,
		ctx: CdContext,
	): Promise<void> {
		const known = openIn(ctx.tenant);
		try {
			const state = await advance(escalationId, ctx);
			if (!state || isClosed(state, ctx.now())) {
				known.delete(escalationId);
				return;
			}
			const deadline = openPage(state)?.accepted?.deadlineAtMs;
			known.set(
				escalationId,
				Math.min(ctx.now() + pollMs, deadline ?? Number.POSITIVE_INFINITY),
			);
		} catch (error) {
			known.set(escalationId, ctx.now() + pollMs);
			if (d.telemetry)
				await emitMetric(d.telemetry, {
					name: ESCALATION_METRICS.failures,
					atMs: ctx.now(),
					attributes: {
						code:
							error instanceof EscalationError
								? error.code
								: "escalation-advance-failed",
					},
				});
			throw error;
		}
	}

	async function discover(ctx: CdContext): Promise<void> {
		const known = openIn(ctx.tenant);
		const after = cursors.get(ctx.tenant);
		for await (const { position, event } of readJournal(d.store, {
			filter: { type: ESCALATION_EVENTS.opened },
			...(after === undefined ? undefined : { after }),
		})) {
			if (event.tenant === ctx.tenant && !known.has(event.streamId))
				known.set(event.streamId, 0);
			cursors.set(ctx.tenant, position);
		}
	}

	return Object.freeze({
		async open(incident, policy, ctx) {
			const escalationId = escalationStream(ctx.tenant, incident.incidentId);
			const existing = await load(escalationId);
			if (existing) return existing;
			await append(
				escalationId,
				0,
				{
					type: ESCALATION_EVENTS.opened,
					data: {
						incidentId: incident.incidentId,
						title: incident.title,
						...(incident.details === undefined
							? undefined
							: { details: incident.details }),
						policy,
						openedAtMs: ctx.now(),
					},
				},
				ctx,
			);
			await advanceDue(escalationId, ctx).catch(() => undefined);
			const state = await load(escalationId);
			if (!state)
				throw new EscalationError(
					"escalation-advance-failed",
					`${incident.incidentId} was not recorded`,
				);
			return state;
		},
		get(incidentId, ctx) {
			return load(escalationStream(ctx.tenant, incidentId));
		},
		async tick(ctx) {
			await discover(ctx);
			const now = ctx.now();
			const due = [...openIn(ctx.tenant)]
				.filter(([, atMs]) => atMs <= now)
				.sort(([, a], [, b]) => a - b)
				.map(([escalationId]) => escalationId);
			const failures: unknown[] = [];
			const queue = due.values();
			await Promise.all(
				Array.from({ length: MAX_CONCURRENT_ADVANCES }, async () => {
					for (const escalationId of queue)
						await advanceDue(escalationId, ctx).catch((error) => {
							failures.push(error);
						});
				}),
			);
			if (failures.length > 0)
				throw new EscalationError(
					"escalation-advance-failed",
					`${failures.length} of ${due.length} due escalations`,
					{ cause: new AggregateError(failures) },
				);
		},
	} satisfies Escalations);
}
