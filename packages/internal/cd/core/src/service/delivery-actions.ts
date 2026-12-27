import type {
	DurableEventStore,
	EventEnvelope,
	JsonValue,
	PrincipalRef,
} from "@hobo/core";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import type { PromotionRecord } from "../_generated/cd_pb.js";
import { PromotionState } from "../_generated/cd_pb.js";
import {
	checkDeliveryAction,
	checkDeliveryActionDecided,
	checkDeliveryActionProposed,
	checkDeliveryActionSettled,
	checkProposableAction,
} from "../_generated/cue/delivery_actions/parse.js";
import type {
	DeliveryAction,
	DeliveryActionDecided,
	DeliveryActionProposed,
	DeliveryActionSettled,
	ProposableAction,
} from "../_generated/cue/delivery_actions/types.js";
import { principalKey, proposesByDefault } from "../authz/authorizer.js";
import { CD_DEFAULTS } from "../events.js";
import { readJournal } from "../journal.js";
import type {
	BuildId,
	CampId,
	CdAction,
	CdContext,
	ContinuousDelivery,
	FeedResponse,
	Outcome,
	PromotionId,
	Refusal,
	SetId,
	VerificationCommands,
	VerificationId,
} from "../ports.js";
import { rollbackIdFor } from "../promotion/ids.js";
import {
	appendOnce,
	canonicalJson,
	iso,
	msOf,
	readStream,
	sha256Hex,
	toJsonValue,
} from "../promotion/journal.js";
import { PROMOTION_REASON, reason, refuse } from "../promotion/reasons.js";
import type { ReleaseActionVerb } from "./release-actions.js";

export type { DeliveryAction, ProposableAction };
export type DeliveryVerb = DeliveryAction["verb"];

export const DELIVERY_ACTION_EVENTS = Object.freeze({
	proposed: "delivery.ActionProposed",
	decided: "delivery.ActionDecided",
	settled: "delivery.ActionSettled",
});

export const DELIVERY_ACTION_REASON = Object.freeze({
	invalid: "delivery-action-invalid",
	notFound: "delivery-action-not-found",
	unauthorized: "delivery-action-unauthorized",
	closed: "delivery-proposal-closed",
	outdated: "delivery-proposal-outdated",
	ended: "delivery-action-ended",
	unrecorded: "delivery-action-unrecorded",
	unsupported: "delivery-action-unsupported",
} as const);

const CD_ACTION = {
	"promote-origin": "promote",
	approve: "approve",
	reject: "approve",
	abort: "promotion.abort",
	"retry-verification": "verification.rerun",
	rollback: "rollback",
	"canary-trial": "promotion.abort",
} as const satisfies Record<DeliveryVerb, CdAction>;

const RETRY_LATER: ReadonlySet<string> = new Set([
	PROMOTION_REASON.campHeld,
	PROMOTION_REASON.contractUncertain,
	PROMOTION_REASON.journalConflict,
	"verification-journal-conflict",
	"verification-revision-unobserved",
	"verification-still-running",
	"verification-suite-unsupported",
	"cd-authz-unrecorded",
]);

const RELEASE_VERB = {
	"promote-origin": "execute",
	approve: "approve",
	reject: "reject",
	abort: "pause",
	"retry-verification": "retry",
	rollback: "recover",
	"canary-trial": "pause",
} as const satisfies Record<DeliveryVerb, ReleaseActionVerb>;

export function releaseVerbFor(
	principal: PrincipalRef,
	verb: DeliveryVerb,
): ReleaseActionVerb {
	const release = RELEASE_VERB[verb];
	return proposesByDefault(principal) && release !== "approve"
		? "propose"
		: release;
}

const BEFORE_APPROVAL: ReadonlySet<PromotionState> = new Set([
	PromotionState.QUEUED,
	PromotionState.RESOLVING,
	PromotionState.AWAITING_APPROVAL,
]);

const FINISHED: ReadonlySet<PromotionState> = new Set([
	PromotionState.PROMOTED,
	PromotionState.ROLLED_BACK,
	PromotionState.REJECTED,
	PromotionState.FAILED,
	PromotionState.SUPERSEDED,
]);

export type DeliveryScope = Readonly<{
	admits(app: string, verb: DeliveryVerb): Promise<boolean>;
}>;

export type DeliveryProposal = Readonly<{
	proposal: DeliveryActionProposed;
	state: "awaiting-approval" | "approved" | "rejected" | "settled" | "expired";
	decided?: DeliveryActionDecided;
	settled?: DeliveryActionSettled;
}>;

export type OpenProposal = Readonly<{
	proposalId: string;
	verb: ProposableAction["verb"];
	subject: string;
	reason: string;
	proposedBy: string;
	expiresAt: string;
}>;

export function openProposals(
	proposals: readonly DeliveryProposal[],
	app: string,
): OpenProposal[] {
	return proposals
		.filter(
			({ state, proposal }) =>
				(state === "awaiting-approval" || state === "approved") &&
				proposal.app === app,
		)
		.map(({ proposal: { proposalId, action, proposedBy, expiresAt } }) => ({
			proposalId,
			verb: action.verb,
			subject: action.verb === "rollback" ? action.campId : action.id,
			reason: action.reason,
			proposedBy,
			expiresAt,
		}));
}

export type DeliveryActionResult = Readonly<{
	status: "applied" | "proposed" | "rejected";
	verb: DeliveryVerb;
	id: string;
	promotion?: PromotionRecord;
	proposal?: DeliveryProposal;
}>;

export type DeliveryActionDeps = Readonly<{
	store: DurableEventStore;
	tenant: string;
	now: () => number;
	cd: Pick<
		ContinuousDelivery,
		| "build"
		| "promotions"
		| "pipelines"
		| "desired"
		| "verification"
		| "authorizer"
	> &
		Readonly<{ verificationCommands: VerificationCommands }>;
}>;

export interface DeliveryActions {
	dispatch(
		input: DeliveryAction,
		ctx: CdContext,
		scope?: DeliveryScope,
	): Promise<Outcome<DeliveryActionResult>>;
	propose(
		action: ProposableAction,
		ctx: CdContext,
	): Promise<Outcome<DeliveryActionResult>>;
	withdraw(
		input: Readonly<{ id: string; reason: string }>,
		ctx: CdContext,
	): Promise<Outcome<DeliveryActionResult>>;
	proposals(): Promise<readonly DeliveryProposal[]>;
}

type Subject = Readonly<{ app: string; buildId: string }>;

function isProposalId(id: string): boolean {
	return id.startsWith("proposal_");
}

function streamOf(proposalId: string): string {
	return `cd-delivery-${proposalId}`;
}

function missing(action: DeliveryAction): Refusal {
	const subject =
		"id" in action
			? action.id
			: "campId" in action
				? action.campId
				: `${action.pipeline}/${action.node}`;
	return refuse(
		reason(
			DELIVERY_ACTION_REASON.notFound,
			`${subject} is not a delivery this caller can act on`,
			"Read the pipeline status and use an id it lists.",
			subject,
		),
	);
}

function invalid(): Refusal {
	return refuse(
		reason(
			DELIVERY_ACTION_REASON.invalid,
			"the delivery action does not parse",
			"Send one known verb with its id, reason and idempotency key.",
		),
	);
}

function unauthorized(principal: PrincipalRef, id: string): Refusal {
	return refuse(
		reason(
			DELIVERY_ACTION_REASON.unauthorized,
			`${principalKey(principal)} may propose this action but not decide it`,
			"Ask a person with the grant for this action to approve or reject it.",
			id,
		),
	);
}

function foldProposal(
	events: readonly EventEnvelope[],
	tenant: string,
	nowMs: number,
): DeliveryProposal | undefined {
	let proposal: DeliveryActionProposed | undefined;
	let decided: DeliveryActionDecided | undefined;
	let settled: DeliveryActionSettled | undefined;
	for (const event of events) {
		if (event.tenant !== tenant) return undefined;
		const data = toJsonValue(event.data);
		if (event.type === DELIVERY_ACTION_EVENTS.proposed) {
			const parsed = checkDeliveryActionProposed(data);
			if (parsed.ok) proposal ??= parsed.value;
		} else if (event.type === DELIVERY_ACTION_EVENTS.decided) {
			const parsed = checkDeliveryActionDecided(data);
			if (parsed.ok) decided ??= parsed.value;
		} else if (event.type === DELIVERY_ACTION_EVENTS.settled) {
			const parsed = checkDeliveryActionSettled(data);
			if (parsed.ok) settled ??= parsed.value;
		}
	}
	if (!proposal) return undefined;
	const expired = (msOf(proposal.expiresAt) ?? 0) <= nowMs;
	const state = settled
		? "settled"
		: decided
			? decided.decision
			: expired
				? "expired"
				: "awaiting-approval";
	return {
		proposal,
		state,
		...(decided && { decided }),
		...(settled && { settled }),
	};
}

export function createDeliveryActions(d: DeliveryActionDeps): DeliveryActions {
	const { cd } = d;

	async function appOf(buildId: string): Promise<Subject | undefined> {
		const build = await cd.build.get(buildId as BuildId);
		const app = build?.manifest?.bindle;
		return app ? { app, buildId } : undefined;
	}

	async function subjectOf(
		action: DeliveryAction,
	): Promise<Subject | undefined> {
		switch (action.verb) {
			case "promote-origin": {
				const pipeline = await cd.pipelines.get(action.pipeline);
				return pipeline ? { app: pipeline.bindle, buildId: "" } : undefined;
			}
			case "rollback": {
				const current = await cd.desired.current(action.campId as CampId);
				return current ? appOf(current.buildId) : undefined;
			}
			case "retry-verification": {
				const result = await cd.verification.get(action.id as VerificationId);
				return result ? appOf(result.buildId) : undefined;
			}
			default: {
				const promotion = await cd.promotions.get(action.id as PromotionId);
				return promotion ? appOf(promotion.buildId) : undefined;
			}
		}
	}

	async function ended(
		promotion: PromotionRecord,
		campId: string,
	): Promise<boolean> {
		return (
			FINISHED.has(promotion.state) &&
			(await cd.desired.current(campId as CampId))?.buildId !==
				promotion.buildId
		);
	}

	async function outdated({
		proposal: { action, buildId },
		decided,
	}: DeliveryProposal): Promise<boolean> {
		if (action.verb !== "rollback") return false;
		const earlier = await cd.promotions.get(
			rollbackIdFor(d.tenant, action.idempotencyKey),
		);
		if (earlier) return !decided || ended(earlier, action.campId);
		return (await subjectOf(action))?.buildId !== buildId;
	}

	async function repeated(
		action: ProposableAction,
		promotionId: string,
		proposal?: DeliveryProposal,
	): Promise<Outcome<DeliveryActionResult>> {
		const promotion = await cd.promotions.get(promotionId as PromotionId);
		if (
			action.verb === "rollback" &&
			promotion &&
			(await ended(promotion, action.campId))
		)
			return refuse(
				reason(
					DELIVERY_ACTION_REASON.ended,
					`${promotionId} already ended and ${action.campId} has changed since, so nothing was proposed`,
					"Send a new idempotency key to roll back the current build.",
					promotionId,
				),
			);
		return {
			ok: true,
			value: {
				status: "applied",
				verb: action.verb,
				id: promotionId,
				...(promotion && { promotion }),
				...(proposal && { proposal }),
			},
		};
	}

	function closed({ proposal, decided, state }: DeliveryProposal): Refusal {
		const why = decided?.reason ? `: ${decided.reason}` : "";
		return refuse(
			reason(
				DELIVERY_ACTION_REASON.closed,
				`proposal ${proposal.proposalId} is ${decided?.decision ?? state}${why}`,
				"Propose the action again with a new reason or idempotency key if it is still needed.",
				proposal.proposalId,
			),
		);
	}

	function refusedOutcome(
		{ code, message }: DeliveryActionSettled,
		id: string,
	) {
		return refuse(
			reason(
				code ?? DELIVERY_ACTION_REASON.closed,
				message ?? `proposal ${id} was refused`,
				"Fix the cause, then propose the action again with a new reason or idempotency key.",
				id,
			),
		);
	}

	async function load(proposalId: string) {
		return foldProposal(
			await readStream(d.store, streamOf(proposalId)),
			d.tenant,
			d.now(),
		);
	}

	async function record<T>(
		proposalId: string,
		type: string,
		data: T,
		actor: PrincipalRef,
	): Promise<DeliveryProposal | undefined> {
		await appendOnce({
			store: d.store,
			streamId: streamOf(proposalId),
			type,
			data: toJsonValue(data),
			idempotencyKey: type,
			tenant: d.tenant,
			actor,
		});
		return load(proposalId);
	}

	const unrecorded = (id: string): Refusal =>
		refuse(
			reason(
				DELIVERY_ACTION_REASON.unrecorded,
				`the journal did not record the change to ${id}`,
				"Check the journal, then send the same request again.",
				id,
			),
		);

	async function promotionFor(
		buildId: string,
		pipeline: string,
		node: string,
	): Promise<PromotionRecord | undefined> {
		return (await cd.promotions.list()).find(
			(promotion) =>
				promotion.buildId === buildId &&
				promotion.pipeline === pipeline &&
				promotion.node === node,
		);
	}

	async function run(
		action: DeliveryAction,
		ctx: CdContext,
		expectedCurrentBuildId?: BuildId,
	): Promise<Outcome<DeliveryActionResult>> {
		const { verb } = action;
		const applied = (
			result: Outcome<PromotionRecord>,
		): Outcome<DeliveryActionResult> =>
			result.ok
				? {
						ok: true,
						value: {
							status: "applied",
							verb,
							id: result.value.promotionId,
							promotion: result.value,
						},
					}
				: result;
		switch (action.verb) {
			case "promote-origin": {
				const { pipeline, node, origin, idempotencyKey } = action;
				const result = await cd.pipelines.promoteByOrigin(
					{ pipeline, node, origin, idempotencyKey: idempotencyKey ?? "" },
					ctx,
				);
				if (!result.ok) return result;
				const promotion = await promotionFor(
					result.value.buildId,
					pipeline,
					node,
				);
				return {
					ok: true,
					value: {
						status:
							promotion?.proposal && BEFORE_APPROVAL.has(promotion.state)
								? "proposed"
								: "applied",
						verb,
						id: promotion?.promotionId ?? result.value.buildId,
						...(promotion && { promotion }),
					},
				};
			}
			case "approve":
				return applied(
					await cd.promotions.approve(action.id as PromotionId, ctx),
				);
			case "reject": {
				const id = action.id as PromotionId;
				const result = await cd.promotions.reject?.(id, action.reason, ctx);
				if (!result) return unsupported(verb);
				if (result.ok) return applied(result);
				const recorded = await cd.promotions.get(id);
				const denial = `${principalKey(ctx.principal)} — ${action.reason.trim()}`;
				return recorded?.state === PromotionState.REJECTED &&
					result.reasons[0]?.code === PROMOTION_REASON.notAwaitingApproval &&
					recorded.reasons.some((item) => item.message.includes(denial))
					? applied({ ok: true, value: recorded })
					: result;
			}
			case "abort": {
				const result = await cd.promotions.abort?.(
					{ promotionId: action.id as PromotionId, reason: action.reason },
					ctx,
				);
				return result ? applied(result) : unsupported(verb);
			}
			case "rollback":
				return applied(
					await cd.promotions.rollback(
						{
							campId: action.campId as CampId,
							reason: action.reason,
							idempotencyKey: action.idempotencyKey,
							...(expectedCurrentBuildId !== undefined && {
								expectedCurrentBuildId,
							}),
							...(action.toSetId && { toSetId: action.toSetId as SetId }),
						},
						ctx,
					),
				);
			case "canary-trial":
				return { ok: true, value: { status: "applied", verb, id: action.id } };
			case "retry-verification": {
				const result = await cd.verificationCommands.rerun(
					{
						verificationId: action.id as VerificationId,
						reason: action.reason,
						idempotencyKey: action.idempotencyKey,
					},
					ctx,
				);
				return result.ok
					? { ok: true, value: { status: "applied", verb, id: result.value } }
					: result;
			}
		}
	}

	function unsupported(verb: DeliveryVerb): Refusal {
		return refuse(
			reason(
				DELIVERY_ACTION_REASON.unsupported,
				`this delivery service cannot ${verb}`,
				"Run the action on a host that composes it.",
				verb,
			),
		);
	}

	async function propose(
		action: ProposableAction,
		subject: Subject,
		ctx: CdContext,
	): Promise<Outcome<DeliveryActionResult>> {
		let round = 0;
		let known: DeliveryProposal | undefined;
		let proposalId: string;
		do {
			const digest = sha256Hex(
				canonicalJson([d.tenant, principalKey(ctx.principal), action, round]),
			);
			proposalId = `proposal_${digest.slice(0, 24)}`;
			known = await load(proposalId);
			round += 1;
		} while (known?.state === "expired");
		if (known?.state === "rejected") return closed(known);
		if (known?.settled)
			return known.settled.outcome === "applied"
				? repeated(action, known.settled.subject, known)
				: refusedOutcome(known.settled, proposalId);
		if (!known && action.verb === "rollback") {
			const id = rollbackIdFor(d.tenant, action.idempotencyKey);
			if (await cd.promotions.get(id)) return repeated(action, id);
		}
		const at = ctx.now();
		const recorded =
			known ??
			(await record(
				proposalId,
				DELIVERY_ACTION_EVENTS.proposed,
				{
					proposalId,
					app: subject.app,
					buildId: subject.buildId,
					action,
					proposedBy: principalKey(ctx.principal),
					proposedAt: iso(at),
					expiresAt: iso(at + CD_DEFAULTS.approvalTtlMs),
				},
				ctx.principal,
			));
		return recorded
			? {
					ok: true,
					value: {
						status: "proposed",
						verb: action.verb,
						id: proposalId,
						proposal: recorded,
					},
				}
			: unrecorded(proposalId);
	}

	async function settle(
		view: DeliveryProposal,
		ctx: CdContext,
	): Promise<Outcome<DeliveryActionResult>> {
		const { proposalId, action, buildId } = view.proposal;
		const result = await run(action, ctx, buildId as BuildId);
		const failure = result.ok ? undefined : result.reasons[0];
		if (failure && RETRY_LATER.has(failure.code)) return result;
		const settled = await record(
			proposalId,
			DELIVERY_ACTION_EVENTS.settled,
			{
				proposalId,
				outcome: result.ok ? "applied" : "refused",
				settledAt: iso(ctx.now()),
				subject: result.ok ? result.value.id : "",
				...(failure && { code: failure.code, message: failure.message }),
			},
			ctx.principal,
		);
		if (!settled?.settled) return unrecorded(proposalId);
		return result.ok
			? { ok: true, value: { ...result.value, proposal: settled } }
			: result;
	}

	async function decide(
		action: Extract<DeliveryAction, { verb: "approve" | "reject" }>,
		ctx: CdContext,
		scope: DeliveryScope | undefined,
	): Promise<Outcome<DeliveryActionResult>> {
		const { id, verb } = action;
		const view = await load(id);
		if (!view || (scope && !(await scope.admits(view.proposal.app, verb))))
			return missing(action);
		if (proposesByDefault(ctx.principal))
			return unauthorized(ctx.principal, id);
		const decision = await cd.authorizer.authorize(
			verb === "reject" ? "approve" : CD_ACTION[view.proposal.action.verb],
			{ proposalId: id, ...authorizationSubject(view.proposal) },
			ctx,
		);
		if (!decision.ok) return decision;
		if (decision.value.proposalOnly) return unauthorized(ctx.principal, id);
		const wanted = verb === "approve" ? "approved" : "rejected";
		if (view.state === "expired") return closed(view);
		if (verb === "approve" && !view.settled && (await outdated(view)))
			return refuse(
				reason(
					DELIVERY_ACTION_REASON.outdated,
					`the Camp no longer runs the build that proposal ${id} rolls back`,
					"Read the pipeline status, then propose the rollback again if it is still needed.",
					id,
				),
			);
		const decided = view.decided
			? view
			: await record(
					id,
					DELIVERY_ACTION_EVENTS.decided,
					{
						proposalId: id,
						decision: wanted,
						decidedBy: principalKey(ctx.principal),
						decidedAt: iso(ctx.now()),
						decisionId: decision.value.decisionId,
						...(action.verb === "reject" && { reason: action.reason }),
					},
					ctx.principal,
				);
		if (!decided?.decided) return unrecorded(id);
		if (decided.decided.decision !== wanted) return closed(decided);
		if (wanted === "rejected")
			return {
				ok: true,
				value: { status: "rejected", verb, id, proposal: decided },
			};
		const { settled } = decided;
		if (!settled) return settle(decided, ctx);
		return settled.outcome === "applied"
			? {
					ok: true,
					value: {
						status: "applied",
						verb: decided.proposal.action.verb,
						id: settled.subject,
						proposal: decided,
					},
				}
			: refusedOutcome(settled, id);
	}

	return Object.freeze({
		async dispatch(
			input: DeliveryAction,
			ctx: CdContext,
			scope?: DeliveryScope,
		) {
			const parsed = checkDeliveryAction(toJsonValue(input));
			if (!parsed.ok) return invalid();
			const action = parsed.value;
			if (ctx.tenant !== d.tenant) return missing(action);
			if (
				(action.verb === "approve" || action.verb === "reject") &&
				isProposalId(action.id)
			)
				return decide(action, ctx, scope);
			const proposable = checkProposableAction(toJsonValue(action));
			const proposing = proposable.ok && proposesByDefault(ctx.principal);
			if (action.verb === "canary-trial" && !proposing)
				return unsupported(action.verb);
			if (!scope && !proposing) return run(action, ctx);
			const subject = await subjectOf(action);
			if (
				!subject ||
				(scope && !(await scope.admits(subject.app, action.verb)))
			)
				return missing(action);
			if (!proposing) return run(action, ctx);
			const decision = await cd.authorizer.authorize(
				CD_ACTION[action.verb],
				authorizationSubject({ action: proposable.value, ...subject }),
				ctx,
			);
			if (!decision.ok) return decision;
			return decision.value.proposalOnly || action.verb === "canary-trial"
				? propose(proposable.value, subject, ctx)
				: run(action, ctx);
		},

		async propose(input: ProposableAction, ctx: CdContext) {
			const parsed = checkProposableAction(toJsonValue(input));
			if (!parsed.ok) return invalid();
			const action = parsed.value;
			const subject =
				ctx.tenant === d.tenant ? await subjectOf(action) : undefined;
			if (!subject) return missing(action);
			const decision = await cd.authorizer.authorize(
				CD_ACTION[action.verb],
				authorizationSubject({ action, ...subject }),
				ctx,
			);
			return decision.ok ? propose(action, subject, ctx) : decision;
		},

		async withdraw(
			{ id, reason: why }: Readonly<{ id: string; reason: string }>,
			ctx: CdContext,
		): Promise<Outcome<DeliveryActionResult>> {
			const verb = "reject";
			const action = { verb, id, reason: why } as const;
			const parsed = checkDeliveryAction(toJsonValue(action));
			if (!parsed.ok || !isProposalId(id)) return invalid();
			const view = ctx.tenant === d.tenant ? await load(id) : undefined;
			const caller = principalKey(ctx.principal);
			if (!view || view.proposal.proposedBy !== caller) return missing(action);
			if (view.state !== "awaiting-approval") return closed(view);
			const decision = await cd.authorizer.authorize(
				CD_ACTION[view.proposal.action.verb],
				{ proposalId: id, ...authorizationSubject(view.proposal) },
				ctx,
			);
			if (!decision.ok) return decision;
			const proposal = await record(
				id,
				DELIVERY_ACTION_EVENTS.decided,
				{
					proposalId: id,
					decision: "rejected",
					decidedBy: caller,
					decidedAt: iso(ctx.now()),
					decisionId: decision.value.decisionId,
					reason: why,
				},
				ctx.principal,
			);
			if (!proposal?.decided) return unrecorded(id);
			return proposal.decided.decision === "rejected"
				? { ok: true, value: { status: "rejected", verb, id, proposal } }
				: closed(proposal);
		},

		async proposals() {
			const views: DeliveryProposal[] = [];
			for await (const { event } of readJournal(d.store, {
				tenant: d.tenant,
				filter: { type: DELIVERY_ACTION_EVENTS.proposed },
			})) {
				const parsed = checkDeliveryActionProposed(toJsonValue(event.data));
				const view = parsed.ok
					? await load(parsed.value.proposalId)
					: undefined;
				if (view) views.push(view);
			}
			return views.reverse();
		},
	});
}

function authorizationSubject(
	input: Readonly<{ action: ProposableAction; buildId: string }>,
) {
	const { action, buildId } = input;
	switch (action.verb) {
		case "rollback":
			return { campId: action.campId, buildId };
		case "retry-verification":
			return { verificationId: action.id, buildId };
		default:
			return { promotionId: action.id, buildId };
	}
}

function statusOf(result: Outcome<DeliveryActionResult>): number {
	if (result.ok) return result.value.status === "proposed" ? 202 : 200;
	const code = result.reasons[0]?.code ?? "";
	if (code === DELIVERY_ACTION_REASON.invalid) return 400;
	if (code === DELIVERY_ACTION_REASON.notFound) return 404;
	if (
		code === DELIVERY_ACTION_REASON.unauthorized ||
		code === PROMOTION_REASON.unauthorized ||
		code.startsWith("cd-authz-")
	)
		return 403;
	return 409;
}

export function deliveryActionResponse(
	result: Outcome<DeliveryActionResult>,
): FeedResponse {
	const value = result.ok
		? {
				ok: true,
				status: result.value.status,
				verb: result.value.verb,
				id: result.value.id,
			}
		: {
				ok: false,
				status: "refused",
				reasons: result.reasons.map(
					({ code, message, remediation, subject }) => ({
						code,
						message,
						remediation,
						subject,
					}),
				),
			};
	return {
		status: statusOf(result),
		headers: {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store",
		},
		body: new TextEncoder().encode(JSON.stringify(value)),
	};
}

export function parseDeliveryAction(
	body: Uint8Array,
): DeliveryAction | undefined {
	try {
		const value: JsonValue = parseBudgetPolicyDocumentJson(
			new TextDecoder("utf-8", { fatal: true }).decode(body),
		);
		const parsed = checkDeliveryAction(value);
		return parsed.ok ? parsed.value : undefined;
	} catch {
		return undefined;
	}
}
