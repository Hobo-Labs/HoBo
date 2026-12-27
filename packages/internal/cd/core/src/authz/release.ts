import type { PrincipalRef } from "@hobo/core";
import { compareInstants, instant } from "@hobo/core/order";
import { createApprovalLedger } from "../adapters/approval.js";
import { parseDigest } from "../artifacts/digest.js";
import type {
	CdAction,
	CdAuthorizer,
	CdBase,
	CdContext,
	Digest,
} from "../ports.js";
import { appendOnce, digestOf, isJsonObject } from "../promotion/journal.js";
import {
	type ReleasePlanAuthority,
	type ReviewedPlan,
	recheckReleasePlan,
} from "../promotion/release-plan.js";
import { principalKey } from "./authorizer.js";
import { undecidedPolicy } from "./errors.js";
import {
	AuthorityUnchecked,
	assertActive,
	safeCause,
	type UncheckedReason,
	unchecked,
} from "./unchecked.js";

export const RELEASE_DECIDED = "release.AuthorizationDecided";
const governed = {
	inspect: "placement.scores",
	propose: "promote",
	approve: "approve",
	execute: "promote",
	pause: "fanout.halt",
	retry: "fanout.resume",
	recover: "rollback",
	administer: "camp.manage",
	"resolve-uncertain": "drift.remediate",
} as const satisfies Record<string, CdAction>;
export type ReleaseAction = keyof typeof governed;
export type ReleaseRole = "owner" | "operator" | "viewer" | "proposal-only";
type Privileged = Exclude<ReleaseAction, "inspect" | "propose" | "approve">;
type Resolution = Readonly<{
	status: "accepted" | "absent";
	evidenceDigest: Digest;
}>;
type Binding = Readonly<{
	plan: ReviewedPlan;
	targetId: Digest;
	stepId: string;
	operation: string;
	costMinor: number;
	resolution?: Resolution;
}>;
export type ReleaseDispatch = Binding & Readonly<{ action: Privileged }>;
export type ReleaseAuthorization =
	| ReleaseDispatch
	| (Binding &
			Readonly<{
				action: "inspect" | "propose" | "approve";
				purpose?: Privileged;
			}>);
type Assignment = ReviewedPlan["assignments"][number];

export type ReleaseAuthorityDeps = CdBase &
	Readonly<{
		authorizer: CdAuthorizer;
		role(
			principal: PrincipalRef,
			scope: Readonly<{
				tenant: string;
				app: string;
				targetId: Digest;
				stepId: string;
				operation: string;
				action: ReleaseAction;
			}>,
		): Promise<ReleaseRole | undefined>;
		refresh: ReleasePlanAuthority["refresh"];
		evidence(
			plan: ReviewedPlan,
			step: Assignment,
			ctx: CdContext,
		): Promise<
			Readonly<{
				trusted: boolean;
				compatible: boolean;
				buildRequired: boolean;
				expiresAt: number;
				resolution?: Resolution;
			}>
		>;
	}>;

type CheckedReason =
	| "AUTHORIZED"
	| "REVOKED"
	| "WRONG_TARGET"
	| "SELF_APPROVAL"
	| "STALE_PLAN"
	| "APPROVAL_REQUIRED"
	| "INCOMPATIBLE"
	| "UNTRUSTED_PUBLISHER"
	| "BUILD_REQUIRED"
	| "INSUFFICIENT_EVIDENCE";
export type ReleaseDecisionReason =
	| CheckedReason
	| UncheckedReason
	| "AUDIT_UNAVAILABLE";
export type ReleaseDecision = Readonly<{
	allowed: boolean;
	reason: ReleaseDecisionReason;
	decisionId: Digest;
	cause?: string;
}>;

const UNCHECKED_BY = {
	AUTHORIZED: undefined,
	REVOKED: undefined,
	WRONG_TARGET: undefined,
	SELF_APPROVAL: undefined,
	STALE_PLAN: undefined,
	APPROVAL_REQUIRED: undefined,
	INCOMPATIBLE: undefined,
	UNTRUSTED_PUBLISHER: undefined,
	BUILD_REQUIRED: undefined,
	INSUFFICIENT_EVIDENCE: undefined,
	AUTHORITY_UNAVAILABLE: "AUTHORITY_UNAVAILABLE",
	CANCELLED: "CANCELLED",
	AUDIT_UNAVAILABLE: "AUTHORITY_UNAVAILABLE",
} as const satisfies Record<ReleaseDecisionReason, UncheckedReason | undefined>;

export function uncheckedDecision(
	decision: Pick<ReleaseDecision, "reason" | "cause">,
): AuthorityUnchecked | undefined {
	const reason = UNCHECKED_BY[decision.reason];
	return reason && new AuthorityUnchecked(reason, decision.cause);
}

export function decidedAuthority(
	decision: Pick<ReleaseDecision, "allowed" | "reason" | "cause">,
): boolean {
	const undecided = uncheckedDecision(decision);
	if (undecided) throw undecided;
	return decision.allowed && decision.reason === "AUTHORIZED";
}

function may(role: ReleaseRole | undefined, action: ReleaseAction) {
	switch (role) {
		case "owner":
			return true;
		case "operator":
			return action !== "administer";
		case "viewer":
			return action === "inspect";
		case "proposal-only":
			return action === "inspect" || action === "propose";
		default:
			return false;
	}
}
function chain(actor: PrincipalRef) {
	const principals: PrincipalRef[] = [];
	for (let p: PrincipalRef | undefined = actor; p; p = p.delegatedBy) {
		if (
			!p.id?.trim() ||
			principals.length >= 16 ||
			principals.some((a) => principalKey(a) === principalKey(p))
		)
			return [];
		principals.push(p);
	}
	return principals;
}
function independent(left: PrincipalRef, right: PrincipalRef) {
	const a = chain(left),
		b = chain(right);
	return (
		a.length > 0 &&
		b.length > 0 &&
		a.every((x) => b.every((y) => principalKey(x) !== principalKey(y)))
	);
}
function privileged(action: ReleaseAction): action is Privileged {
	return (
		Object.hasOwn(governed, action) &&
		action !== "inspect" &&
		action !== "propose" &&
		action !== "approve"
	);
}

export function createReleaseAuthority(d: ReleaseAuthorityDeps) {
	const ledger = createApprovalLedger(d);
	async function recordedApproval(binding: Digest, by: string) {
		for await (const event of d.store.read(`cd-release-audit-${binding}`)) {
			if (
				event.tenant === d.tenant &&
				event.v === 1 &&
				event.type === RELEASE_DECIDED &&
				isJsonObject(event.data) &&
				event.data.binding === binding &&
				event.data.reason === "AUTHORIZED" &&
				event.data.action === "approve" &&
				digestOf(chain(event.actor)) === by
			)
				return true;
		}
		return false;
	}
	async function authorizedChain(
		actor: PrincipalRef,
		request: ReleaseAuthorization,
		action: ReleaseAction,
	) {
		const identities = chain(actor);
		if (!identities.length) return false;
		if (
			(action === "approve" || action === "resolve-uncertain") &&
			actor.kind !== "user"
		)
			return false;
		for (const p of identities) {
			if (p.kind === "agent" && action !== "propose" && action !== "inspect")
				return false;
			const role = await d.role(p, {
				tenant: d.tenant,
				app: request.plan.app,
				targetId: request.targetId,
				stepId: request.stepId,
				operation: request.operation,
				action,
			});
			if (!may(role, action)) return false;
		}
		return true;
	}
	async function check(
		request: ReleaseAuthorization,
		ctx: CdContext,
		binding: Digest,
		purpose: Privileged,
	): Promise<ReleaseDecisionReason> {
		const { plan, operation, targetId, stepId, action, costMinor, resolution } =
			request;
		assertActive(ctx);
		if (
			!Object.hasOwn(governed, action) ||
			!privileged(purpose) ||
			!(await authorizedChain(ctx.principal, request, action))
		)
			return "REVOKED";
		if (
			!Number.isSafeInteger(ctx.now()) ||
			compareInstants(instant(ctx.now()), instant(plan.expiresAt)) >= 0
		)
			return "STALE_PLAN";
		const live = recheckReleasePlan(plan, await d.refresh(plan, ctx), ctx);
		if (!live.ok) return "STALE_PLAN";
		const step = live.value.assignments.find((row) => row.stepId === stepId);
		if (!step || step.targetId !== targetId || operation !== step.operation)
			return "WRONG_TARGET";
		if (
			costMinor !== step.costMinor ||
			costMinor > plan.ceilingMinor ||
			live.value.projectedMinor > plan.ceilingMinor
		)
			return "STALE_PLAN";
		const subject = { promotionId: binding, scope: "release" };
		const facts = await ledger.facts(subject);
		const { requestedBy, decisionActor } = facts;
		if (
			facts.requestedExpiresAtMs !== undefined &&
			facts.requestedExpiresAtMs !== plan.expiresAt
		)
			return "STALE_PLAN";
		if (action === "approve") {
			if (!requestedBy || facts.decision !== undefined)
				return "APPROVAL_REQUIRED";
			if (!independent(ctx.principal, requestedBy)) return "SELF_APPROVAL";
		}
		if (privileged(action)) {
			if (
				!requestedBy ||
				!decisionActor ||
				facts.decision !== "approved" ||
				facts.decidedBy !== digestOf(chain(decisionActor))
			)
				return "APPROVAL_REQUIRED";
			if (
				!independent(requestedBy, decisionActor) ||
				!independent(ctx.principal, decisionActor)
			)
				return "SELF_APPROVAL";
			if (!(await recordedApproval(binding, facts.decidedBy)))
				return "APPROVAL_REQUIRED";
		}
		const audit = await d.authorizer.authorize(
			governed[action],
			{
				promotionId: binding,
				buildId: plan.releaseId,
				campId: step.target.campId,
				releaseAction: action,
				planDigest: plan.planDigest,
				targetId,
			},
			ctx,
		);
		if (!audit.ok) {
			const failed = audit.reasons.find((row) => undecidedPolicy(row.code));
			if (failed)
				throw new AuthorityUnchecked(
					"AUTHORITY_UNAVAILABLE",
					`${failed.code}: ${failed.message}`,
				);
			return "REVOKED";
		}
		if (
			audit.value.proposalOnly &&
			action !== "inspect" &&
			action !== "propose"
		)
			return "REVOKED";
		if (action === "inspect") return "AUTHORIZED";
		const evidence = await d.evidence(live.value, step, ctx);
		if (
			privileged(action) &&
			decisionActor &&
			!(await authorizedChain(decisionActor, request, "approve"))
		)
			return "REVOKED";
		if (!(await authorizedChain(ctx.principal, request, action)))
			return "REVOKED";
		if (evidence.trusted !== true) return "UNTRUSTED_PUBLISHER";
		if (evidence.compatible !== true) return "INCOMPATIBLE";
		if (evidence.buildRequired !== false) return "BUILD_REQUIRED";
		if (
			!Number.isSafeInteger(evidence.expiresAt) ||
			compareInstants(instant(ctx.now()), instant(evidence.expiresAt)) >= 0
		)
			return "INSUFFICIENT_EVIDENCE";
		if (purpose === "resolve-uncertain") {
			if (
				!resolution ||
				!parseDigest(resolution.evidenceDigest) ||
				!(resolution.status === "accepted" || resolution.status === "absent") ||
				resolution.status !== evidence.resolution?.status ||
				resolution.evidenceDigest !== evidence.resolution.evidenceDigest
			)
				return "INSUFFICIENT_EVIDENCE";
		} else if (resolution !== undefined) return "INCOMPATIBLE";
		assertActive(ctx);
		if (compareInstants(instant(ctx.now()), instant(plan.expiresAt)) >= 0)
			return "STALE_PLAN";
		if (action === "propose") {
			if (facts.decision !== undefined) return "STALE_PLAN";
			if (!(await ledger.request(subject, plan.expiresAt, ctx)))
				return "AUDIT_UNAVAILABLE";
		}
		if (action === "approve") {
			const saved = await ledger.decide(
				subject,
				true,
				digestOf(chain(ctx.principal)),
				ctx,
			);
			if (!saved.ok || saved.value !== "approved") return "APPROVAL_REQUIRED";
			const stored = await ledger.facts(subject);
			if (stored.decidedBy !== digestOf(chain(ctx.principal)))
				return "APPROVAL_REQUIRED";
		}
		return "AUTHORIZED";
	}
	async function authorize(
		request: ReleaseAuthorization,
		ctx: CdContext,
	): Promise<ReleaseDecision> {
		const { plan, action, targetId, stepId, operation, costMinor, resolution } =
			request;
		const scoped =
			!!d.tenant && ctx.tenant === d.tenant && plan.tenant === ctx.tenant;
		const actor: PrincipalRef =
			scoped && chain(ctx.principal).length
				? ctx.principal
				: { kind: "system", id: "cd-release-authority" };
		const purpose = privileged(action)
			? action
			: "purpose" in request
				? (request.purpose ?? "execute")
				: "execute";
		const binding = scoped
			? digestOf([
					d.tenant,
					plan.planDigest,
					plan.generation,
					plan.expiresAt,
					plan.ceilingMinor,
					plan.currency,
					targetId,
					stepId,
					operation,
					costMinor,
					purpose,
					resolution ?? null,
				])
			: digestOf([d.tenant, "wrong-target"]);
		let reason: ReleaseDecisionReason = "WRONG_TARGET";
		let cause: string | undefined;
		if (scoped) {
			try {
				reason = await check(request, ctx, binding, purpose);
			} catch (error) {
				const failure = unchecked(error, ctx);
				reason = failure.reason;
				cause = failure.detail;
			}
		}
		function lapsed(): "CANCELLED" | "STALE_PLAN" | undefined {
			if (ctx.signal?.aborted) return "CANCELLED";
			return compareInstants(instant(ctx.now()), instant(plan.expiresAt)) >= 0
				? "STALE_PLAN"
				: undefined;
		}
		if (reason === "AUTHORIZED") reason = lapsed() ?? reason;
		if (reason === "REVOKED" && ctx.signal?.aborted) reason = "CANCELLED";
		const verb = Object.hasOwn(governed, action) ? action : "unknown";
		async function record(
			reason: ReleaseDecisionReason,
		): Promise<ReleaseDecision> {
			const decisionId = digestOf([
				binding,
				verb,
				chain(actor),
				ctx.now(),
				reason,
			]);
			let failure: string | undefined;
			try {
				const saved = await appendOnce({
					failed: (error) => {
						failure = safeCause(error);
					},
					store: d.store,
					streamId: `cd-release-audit-${binding}`,
					tenant: d.tenant,
					actor,
					type: RELEASE_DECIDED,
					idempotencyKey: decisionId,
					data: {
						decisionId,
						binding,
						action: verb,
						reason,
						...(cause ? { cause } : undefined),
					},
				});
				if (saved && saved.tenant === d.tenant) {
					const ended = reason === "AUTHORIZED" ? lapsed() : undefined;
					if (ended) return record(ended);
					return {
						allowed: reason === "AUTHORIZED",
						reason,
						decisionId,
						...(cause ? { cause } : undefined),
					};
				}
			} catch (error) {
				return {
					allowed: false,
					reason: "AUDIT_UNAVAILABLE",
					decisionId,
					cause: safeCause(error),
				};
			}
			return {
				allowed: false,
				reason: "AUDIT_UNAVAILABLE",
				decisionId,
				...(failure ? { cause: failure } : undefined),
			};
		}
		return record(reason);
	}
	return {
		authorize,
		async dispatch(request: ReleaseDispatch, ctx: CdContext) {
			return (
				privileged(request.action) &&
				decidedAuthority(await authorize(request, ctx))
			);
		},
	};
}
