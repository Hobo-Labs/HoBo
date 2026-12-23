import type { DurableEventStore } from "@hobo/core";
import { compareInstants, instant } from "@hobo/core/order";
import { parseDigest, sha256Digest } from "../artifacts/digest.js";
import type { ReleaseRetention } from "../artifacts/release-retention.js";
import type { ReleaseDispatch } from "../authz/release.js";
import { canonicalJson } from "../builds/canonical.js";
import { isJsonObject, stringAt } from "../builds/json.js";
import { refuse } from "../builds/reasons.js";
import type { CdContext, Digest, Outcome, ReconcilerLease } from "../ports.js";
import { streamRevision } from "../posture/journal.js";
import {
	type ReleaseCompatibilityEvidence,
	recheckReleaseCompatibility,
} from "../promotion/release-compatibility.js";
import {
	hasReviewedIdentity,
	planIdentity,
	type ReviewedPlan,
} from "../promotion/release-plan.js";
import {
	createReleaseOperations,
	type OperationProvider,
	releaseOperationId,
} from "../reconcile/release-operations.js";
import {
	evaluateReleaseHealth,
	type ReleaseHealthObservation,
} from "../verification/release-health.js";
import {
	type ReleaseStepPolicy,
	releaseRolloutStream,
	releaseStepPolicyDigest,
} from "./release-controller.js";

type Step = ReviewedPlan["assignments"][number];
export type RecoveryCandidate = Readonly<{
	tenant: string;
	targetId: Digest;
	revision: string;
	healthyAt: number;
	signerValid: boolean;
	healthProof: Digest;
	subject:
		| Readonly<{ kind: "content"; digest: Digest; retained: ReleaseRetention }>
		| Readonly<{
				kind: "revision";
				revision: string;
				immutable: boolean;
				availableUntil: number;
		  }>;
}>;
export type RecoveryRequest = Readonly<{
	original: ReviewedPlan;
	failedStepId: string;
	triggerId: string;
	recovery: ReviewedPlan;
	policy: ReleaseStepPolicy;
}>;
export type RecoveryResult = Readonly<{
	operationId: Digest;
	state:
		| "recovered"
		| "uncertain"
		| "verifying"
		| "failed"
		| "halted"
		| "corrective-pending";
	installedClients: "unchanged";
	databaseRestored: false;
}>;
export interface RecoveryPorts {
	readonly store: DurableEventStore;
	readonly tenant: string;
	authorize(input: ReleaseDispatch, ctx: CdContext): Promise<boolean>;
	holds(lease: ReconcilerLease, step: Step, ctx: CdContext): Promise<boolean>;
	candidates(step: Step, ctx: CdContext): Promise<readonly RecoveryCandidate[]>;
	inspect(
		step: Step,
		ctx: CdContext,
	): Promise<
		Readonly<{
			targetId: Digest;
			stateVersion: string;
			revision: string;
			halted: boolean;
			compatibility: ReleaseCompatibilityEvidence;
		}>
	>;
	provider(step: Step, expectedVersion: string): OperationProvider;
	observations(
		step: Step,
		ctx: CdContext,
	): Promise<readonly ReleaseHealthObservation[]>;
}

const unavailable = () =>
	refuse(
		"RECOVERY_UNAVAILABLE",
		"No eligible recovery is bound to this incident",
		"Hold distribution and review a retained compatible revision or a corrective release",
	);
const drift = () =>
	refuse(
		"CONFLICT",
		"Target changed after recovery review",
		"Inspect the current owner and revision before a new review",
	);
const hash = (text: string) => sha256Digest(new TextEncoder().encode(text));

export function recoveryTriggerDigest(
	original: ReviewedPlan,
	stepId: string,
	triggerId: string,
) {
	return hash(
		"hobo.recovery.v1\n" +
			canonicalJson([original.tenant, original.planDigest, stepId, triggerId]),
	);
}
function eligible(c: RecoveryCandidate, step: Step, ctx: CdContext) {
	const s = c.subject;
	if (
		c.tenant !== ctx.tenant ||
		c.targetId !== step.targetId ||
		!c.signerValid ||
		!parseDigest(c.healthProof) ||
		!Number.isSafeInteger(c.healthyAt) ||
		c.healthyAt <= 0 ||
		c.healthyAt > ctx.now()
	)
		return false;
	if (s.kind === "revision")
		return (
			s.immutable && s.revision === c.revision && s.availableUntil > ctx.now()
		);
	const { retained } = s;
	return (
		!!parseDigest(s.digest) &&
		s.digest === retained.digest &&
		((retained.offline && retained.digests.includes(s.digest)) ||
			(!!retained.retention &&
				retained.retention.expiresAtMs > ctx.now() &&
				!!parseDigest(retained.retention.proof)))
	);
}

export async function recoverRelease(
	d: RecoveryPorts,
	input: RecoveryRequest,
	lease: ReconcilerLease,
	ctx: CdContext,
): Promise<Outcome<RecoveryResult>> {
	const { original, failedStepId, triggerId, recovery, policy } = input;
	const sourceDigest = original.planDigest;
	const inverseDigest = recovery.planDigest;
	const intact = () =>
		original.planDigest === sourceDigest &&
		recovery.planDigest === inverseDigest &&
		hasReviewedIdentity(original) &&
		hasReviewedIdentity(recovery);
	if (!intact()) return unavailable();
	const failed = original.assignments.find((s) => s.stepId === failedStepId);
	const step = recovery.assignments[0];
	if (
		!step ||
		!failed ||
		recovery.assignments.length !== 1 ||
		recovery.stepOrder.length !== 1 ||
		recovery.stepOrder[0] !== step.stepId ||
		step.dependencyIds.length > 0 ||
		recovery.projectedMinor !== step.costMinor ||
		recovery.projectedMinor > recovery.ceilingMinor ||
		failed.targetId !== step.targetId ||
		planIdentity(failed.target) !== planIdentity(step.target) ||
		step.target.campId !== lease.campId ||
		d.tenant !== ctx.tenant ||
		original.tenant !== ctx.tenant ||
		recovery.tenant !== ctx.tenant ||
		recovery.app !== original.app ||
		recovery.planDigest === original.planDigest ||
		recovery.generation <= original.generation ||
		compareInstants(instant(recovery.expiresAt), instant(ctx.now())) <= 0 ||
		step.policyVersion !== releaseStepPolicyDigest(policy) ||
		!triggerId ||
		failed.recovery === "unavailable" ||
		["restore", "shift-back", "halt", "corrective-release"].includes(
			failed.operation,
		)
	)
		return unavailable();
	const inverse = failed.recovery;
	const restoring = inverse === "restore" || inverse === "shift-back";
	if (
		(inverse === "corrective-release"
			? step.operation !== "submit"
			: step.operation !== inverse) ||
		(restoring && policy.revision !== failed.predecessorId) ||
		(inverse === "halt" && policy.revision !== step.predecessorId) ||
		(inverse === "corrective-release" && policy.revision === step.predecessorId)
	)
		return unavailable();
	const trigger = recoveryTriggerDigest(original, failedStepId, triggerId);
	if (!step.evidenceDigests.includes(trigger)) return unavailable();
	const request = {
		plan: recovery,
		stepId: step.stepId,
		action: step.operation,
		targetId: step.targetId,
		requestDigest: hash(
			canonicalJson([trigger, step.configDigest, policy.revision]),
		),
	};
	const operationId = releaseOperationId(request);
	const result = (state: RecoveryResult["state"]): Outcome<RecoveryResult> => ({
		ok: true,
		value: {
			operationId,
			state,
			installedClients: "unchanged",
			databaseRestored: false,
		},
	});
	const authorized = () =>
		d.authorize(
			{
				plan: recovery,
				stepId: step.stepId,
				operation: step.operation,
				costMinor: step.costMinor,
				targetId: step.targetId,
				action: "recover",
			},
			ctx,
		);
	const prepared = async () => {
		if (!restoring) return true;
		const candidates = (await d.candidates(step, ctx))
			.filter((c) => eligible(c, step, ctx))
			.sort((a, b) => b.healthyAt - a.healthyAt);
		const last = candidates[0];
		return (
			!!last &&
			last.revision === policy.revision &&
			step.evidenceDigests.includes(last.healthProof) &&
			!candidates.some(
				(other) =>
					other.healthyAt === last.healthyAt &&
					other.revision !== last.revision,
			)
		);
	};
	try {
		if (!(await authorized()) || !(await d.holds(lease, step, ctx)))
			return unavailable();
		let breach = false;
		for await (const event of d.store.read(releaseRolloutStream(original))) {
			if (
				event.id === triggerId &&
				event.tenant === ctx.tenant &&
				event.v === 1 &&
				event.type === "release.StepObserved" &&
				isJsonObject(event.data) &&
				event.data.planDigest === original.planDigest &&
				event.data.stepId === failedStepId &&
				event.data.status === "HEALTH_BREACH"
			)
				breach = true;
		}
		if (!breach || !(await prepared())) return unavailable();
		const before = await d.inspect(step, ctx);
		if (before.targetId !== step.targetId) return drift();
		if (!recheckReleaseCompatibility(step, before.compatibility, ctx).ok)
			return unavailable();
		const stream = `cd-recovery-${operationId}`;
		const link = async () => {
			let at: number | undefined;
			for await (const event of d.store.read(stream)) {
				if (event.type === "release.RecoveryObserved") continue;
				if (
					event.type !==
						(at === undefined
							? "release.RecoveryRequested"
							: "release.RecoverySent") ||
					event.v !== 1 ||
					event.tenant !== ctx.tenant ||
					!isJsonObject(event.data) ||
					event.data.trigger !== trigger ||
					event.data.operationId !== operationId ||
					!Number.isSafeInteger(event.data.at)
				)
					throw new Error("Invalid recovery link");
				at = Number(event.data.at);
			}
			return at;
		};
		let startedAt = await link();
		const resumed = startedAt !== undefined;
		const unchanged = (state: typeof before) =>
			state.targetId === step.targetId &&
			state.stateVersion === step.stateVersion &&
			state.revision === step.predecessorId;
		if (startedAt === undefined) {
			if (!unchanged(before)) return drift();
			try {
				await d.store.append(
					stream,
					[
						{
							type: "release.RecoveryRequested",
							data: {
								operationId,
								trigger,
								planDigest: recovery.planDigest,
								sourcePlan: original.planDigest,
								at: ctx.now(),
							},
						},
					],
					{
						expectedSeq: 0,
						tenant: ctx.tenant,
						actor: ctx.principal,
						fenceToken: lease.fence,
					},
				);
			} catch {
				if ((await link()) === undefined) return unavailable();
			}
			startedAt = await link();
			if (startedAt === undefined) return unavailable();
		}
		const provider = d.provider(step, step.stateVersion);
		const operations = createReleaseOperations(d.store, {
			tenant: d.tenant,
			authorize: authorized,
			holds: (l) => d.holds(l, step, ctx),
		});
		const out = await operations.resume(
			{ ...request, idempotencyKey: operationId },
			lease,
			{
				idempotent: provider.idempotent,
				observe: (ref, context) => provider.observe(ref, context),
				send: async (ref, context) => {
					const fresh = await d.inspect(step, context);
					if (
						!unchanged(fresh) ||
						!recheckReleaseCompatibility(step, fresh.compatibility, context)
							.ok ||
						!(await prepared()) ||
						!(await authorized()) ||
						!(await d.holds(lease, step, context)) ||
						!intact() ||
						step.policyVersion !== releaseStepPolicyDigest(policy)
					)
						throw new Error("Recovery no longer authorized");
					if (resumed) {
						const at = context.now();
						await d.store.append(
							stream,
							[
								{
									type: "release.RecoverySent",
									data: { operationId, trigger, at },
								},
							],
							{
								expectedSeq: await streamRevision(d.store, stream),
								tenant: context.tenant,
								actor: context.principal,
								fenceToken: lease.fence,
							},
						);
						startedAt = at;
					}
					return provider.send(ref, context);
				},
			},
			ctx,
		);
		if (!out.ok) return out;
		if (out.value.status !== "accepted") return result("uncertain");
		const observed = await d.inspect(step, ctx);
		if (observed.targetId !== step.targetId) return drift();
		if (inverse === "halt")
			return result(observed.halted ? "halted" : "verifying");
		if (inverse === "corrective-release") return result("corrective-pending");
		if (observed.revision !== policy.revision)
			return observed.revision === step.predecessorId
				? result("verifying")
				: drift();
		const health = evaluateReleaseHealth(
			{
				tenant: ctx.tenant,
				targetId: step.targetId,
				stepId: step.stepId,
				startedAt,
				revision: policy.revision,
				source: policy.source,
				policy: policy.health,
			},
			await d.observations(step, ctx),
			ctx,
		);
		if (health.action !== "advance" && health.action !== "halt")
			return result("verifying");
		const status = health.action === "advance" ? "READY" : "HEALTH_BREACH";
		const recorded = async () => {
			let version = 0;
			let last: string | undefined;
			for await (const event of d.store.read(stream)) {
				version = event.seq;
				if (
					event.type === "release.RecoveryObserved" &&
					isJsonObject(event.data)
				)
					last = stringAt(event.data, "status");
			}
			return { version, last };
		};
		const { version, last } = await recorded();
		if (last !== status)
			try {
				await d.store.append(
					stream,
					[
						{
							type: "release.RecoveryObserved",
							data: {
								operationId,
								stepId: step.stepId,
								planDigest: recovery.planDigest,
								sourcePlan: original.planDigest,
								sourceStep: failedStepId,
								status,
								at: ctx.now(),
							},
						},
					],
					{
						expectedSeq: version,
						tenant: ctx.tenant,
						actor: ctx.principal,
						fenceToken: lease.fence,
					},
				);
			} catch {
				if (status === "READY" && (await recorded()).last !== status)
					return result("verifying");
			}
		return result(status === "READY" ? "recovered" : "failed");
	} catch {
		return unavailable();
	}
}
