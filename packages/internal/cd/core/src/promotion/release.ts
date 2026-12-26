import type { ResolvedDeploymentSet } from "@hobo/control-plane";
import type { DurableEventStore } from "@hobo/core";
import { isFresh } from "@hobo/core/freshness";
import {
	BuildSubject,
	type DeltaRecord,
	type PipelineNodeRecord,
	PipelineNodeRecordSchema,
	type PipelineRecord,
	PromotionState,
	RolloutStrategy,
	SetOrigin,
	type SetRecord,
	TaskDefinitionRecordSchema,
} from "../_generated/cd_pb.js";
import {
	checkReleaseObservation,
	parseReleasePolicy,
} from "../_generated/cue/review/parse.js";
import type {
	ReleasePolicy as Policy,
	ReleaseObservation,
} from "../_generated/cue/review/types.js";
import { approvalSubject, createApprovalLedger } from "../adapters/approval.js";
import { CD_STREAMS } from "../events.js";
import { subjectOf } from "../pipelines/graph.js";
import type {
	ApprovalPort,
	BuildId,
	BuildLedger,
	CampId,
	CdContext,
	DesiredStateReader,
	PipelineController,
	PromotionService,
	SetId,
	SetResolver,
} from "../ports.js";
import { stagePercentsFor } from "../rollout/lowering.js";
import {
	parseVerificationSpec,
	READINESS_SUITE,
} from "../verification/spec.js";
import { promotionIdFor, rollbackIdFor } from "./ids.js";
import { body, digestOf, readStream } from "./journal.js";
import { PROMOTION_REASON } from "./reasons.js";
import { foldPromotion, STEP } from "./state.js";

export type ReleasePolicy = Readonly<
	Policy & {
		preview: CampId;
		staging: CampId;
		production: CampId;
		buildId: BuildId;
	}
>;
type Stage = "staging" | "production";
export type ReleaseDependencies = Readonly<{
	tenant: string;
	store: DurableEventStore;
	approvals: ApprovalPort;
	promotions: PromotionService;
	pipelines: Pick<PipelineController, "get">;
	desired: DesiredStateReader;
	build: BuildLedger;
	resolver: SetResolver;
	route: (campId: CampId) => Promise<Readonly<ReleaseObservation> | undefined>;
	wait: (ms: number) => Promise<void>;
}>;
type Prepared = Readonly<{
	resolved: ResolvedDeploymentSet;
	delta: DeltaRecord;
}>;
export function releaseNodeHash(
	pipeline: PipelineRecord,
	node: PipelineNodeRecord,
) {
	return digestOf({
		pipeline: pipeline.name,
		bindle: pipeline.bindle,
		subject: pipeline.subject,
		node: body(PipelineNodeRecordSchema, node),
		...(node.hooks.some((hook) => hook.task !== "") && {
			tasks: pipeline.tasks.map((task) =>
				body(TaskDefinitionRecordSchema, task),
			),
		}),
	});
}
export function releasePlanHash({ resolved, delta }: Prepared) {
	return digestOf({
		campId: delta.campId,
		buildId: delta.buildId,
		base: delta.baseSetId,
		plan: resolved.planHash,
		choices: resolved.matches,
		changes: delta.changes,
		environment: delta.infrastructureDiff,
		secretRefs: resolved.secretRefs,
	});
}
function hold(reason: string) {
	return { state: "held" as const, reason };
}
async function verified(
	d: ReleaseDependencies,
	camp: CampId,
	p: ReleasePolicy,
	ctx: CdContext,
) {
	const set = await d.desired.current(camp);
	if (
		!set ||
		set.tenant !== d.tenant ||
		set.campId !== camp ||
		set.origin === SetOrigin.TEARDOWN
	)
		return;
	const id = set.buildId as BuildId;
	const artifacts = (await d.build.get(id))?.manifest?.artifacts;
	const artifact = artifacts?.[0];
	if (
		!artifact ||
		artifacts?.length !== 1 ||
		!/^sha256:[a-f0-9]{64}$/u.test(artifact.digest) ||
		(await d.build.isUsable(id)) !== true
	)
		return;
	const observation = checkReleaseObservation(await d.route(camp));
	if (!observation.ok) return;
	const seen = observation.value;
	const now = ctx.now();
	if (
		seen.setId !== set.setId ||
		seen.digest !== artifact.digest ||
		seen.healthy !== true ||
		seen.consecutive < p.minHealthy ||
		!isFresh(seen.observedAtMs, now, p.maxAgeMs, 0)
	)
		return;
	return {
		setId: set.setId as SetId,
		digest: artifact.digest,
		buildId: id,
		planHash: set.planHash,
	};
}
function validBudget(p: ReleasePolicy, ctx: CdContext) {
	return (
		p.waitMs >= 2 &&
		Number.isFinite(new Date(p.deadlineMs).getTime()) &&
		Number.isFinite(new Date(ctx.now() + p.waitMs).getTime())
	);
}
async function evaluate(
	d: ReleaseDependencies,
	p: ReleasePolicy,
	stage: Stage,
	ctx: CdContext,
) {
	parseReleasePolicy(p);
	if (!validBudget(p, ctx)) return hold("invalid-wait-budget");
	if (
		d.tenant !== ctx.tenant ||
		p.stagingNode === p.productionNode ||
		new Set([p.preview, p.staging, p.production]).size !== 3 ||
		(stage !== "production" && stage !== "staging")
	)
		return hold("invalid-target");
	if (p.compatibility === "irreversible")
		return hold("restore-decision-required");
	if (ctx.now() >= p.deadlineMs) return hold("stale-review");
	const source = stage === "staging" ? p.preview : p.staging;
	const evidence = [];
	for (const camp of stage === "staging"
		? [p.preview]
		: [p.preview, p.staging]) {
		const proof = await verified(d, camp, p, ctx);
		if (!proof || proof.digest !== p.digest || proof.buildId !== p.buildId)
			return hold("unverified-source");
		evidence.push(proof);
	}
	const target = p[stage];
	const prior = await verified(d, target, p, ctx);
	const base = await d.desired.current(target);
	const build = await d.build.get(p.buildId);
	if (
		!prior ||
		!base ||
		base.setId !== prior.setId ||
		!build ||
		prior.buildId === p.buildId
	)
		return hold("no-healthy-predecessor");
	const pipeline = await d.pipelines.get(p.pipeline);
	const nodeName = stage === "staging" ? p.stagingNode : p.productionNode;
	const node = pipeline?.nodes.find((entry) => entry.name === nodeName);
	if (
		!pipeline ||
		pipeline.name !== p.pipeline ||
		subjectOf(pipeline.subject) !== BuildSubject.BINDLE ||
		!build.manifest ||
		subjectOf(build.manifest.subject) !== BuildSubject.BINDLE ||
		!pipeline.bindle ||
		pipeline.bindle !== build.manifest.bindle ||
		!node ||
		node.strategy !== RolloutStrategy.CANARY ||
		(node.placement === "" && !node.campIds.includes(target)) ||
		!node.verification
	)
		return hold("unverified-canary");
	const checks = parseVerificationSpec(node.verification);
	const stages = stagePercentsFor(node.strategy, node.stagePercents);
	if (
		!checks.ok ||
		checks.value.suites.some((s) => s.suite === READINESS_SUITE) ||
		!stages.ok ||
		stages.value.length < 2
	)
		return hold("unverified-canary");
	const nodeHash = releaseNodeHash(pipeline, node);
	const outcome = await d.resolver.resolve(
		{ build, campId: target, intent: "promote", base, sourceCampId: source },
		ctx,
	);
	if (outcome.ok !== true) return hold("resolution-refused");
	const { delta } = outcome.value;
	const binding = releasePlanHash(outcome.value);
	const review = {
		candidatePlanHash: outcome.value.resolved.planHash,
		nodeName,
		nodeHash,
		stages: stages.value,
		tenant: d.tenant,
		policy: { ...p },
		stage,
		source,
		target,
		prior,
		evidence,
		binding,
		differences: delta.infrastructureDiff,
		changes: delta.changes,
	};
	return { state: "review" as const, review };
}
type Review = Extract<
	Awaited<ReturnType<typeof evaluate>>,
	{ state: "review" }
>["review"];
function identity(r: Review) {
	const token = digestOf(r);
	const idempotencyKey = [
		"release",
		r.policy.deadlineMs,
		r.binding.slice(7),
		r.nodeHash.slice(7),
		token.slice(7),
	].join(":");
	const id = promotionIdFor(r.tenant, idempotencyKey);
	const subject = { promotionId: id, scope: "verified-release" };
	return {
		idempotencyKey,
		id,
		subject,
		requestId: approvalSubject(id, subject.scope),
	};
}
export async function reviewArtifactRelease(
	d: ReleaseDependencies,
	p: ReleasePolicy,
	stage: Stage,
	ctx: CdContext,
) {
	p = structuredClone(p);
	const checked = await evaluate(d, p, stage, ctx);
	if (checked.state === "held") return checked;
	const { requestId } = identity(checked.review);
	const pending = await d.approvals.request(
		{
			subject: requestId,
			expiresAtMs: p.deadlineMs,
			summary: `Promote ${p.digest} to ${checked.review.target} from ${checked.review.prior.digest}`,
			obligations: [
				checked.review.binding,
				`Canary ${p.pipeline}/${checked.review.nodeName} at ${checked.review.stages.join(", ")} percent`,
				checked.review.nodeHash,
				p.compatibility,
				`Healthy samples ${p.minHealthy}`,
				`Wait ms ${p.waitMs}`,
			],
		},
		ctx,
	);
	if (pending.requestId !== requestId) return hold("approval-mismatch");
	return { ...checked, requestId };
}

function candidate(
	set: SetRecord | undefined,
	r: Review,
	applied: string | undefined,
) {
	return (
		set?.buildId === r.policy.buildId &&
		set.tenant === r.tenant &&
		set.campId === r.target &&
		set.setId === applied &&
		set.planHash === r.candidatePlanHash &&
		set.predecessorSetId === r.prior.setId
	);
}
export async function deliverArtifactRelease(
	d: ReleaseDependencies,
	approved: Review,
	ctx: CdContext,
) {
	const r = structuredClone(approved);
	const { policy: p, target, prior } = r;
	parseReleasePolicy(p);
	if (!validBudget(p, ctx)) return hold("invalid-wait-budget");
	if (
		d.tenant !== r.tenant ||
		ctx.tenant !== d.tenant ||
		p.compatibility === "irreversible"
	)
		return hold("invalid-review");
	const { idempotencyKey, id, subject } = identity(r);
	const ledger = createApprovalLedger({
		tenant: d.tenant,
		store: d.store,
		now: ctx.now,
	});
	const approval = await ledger.facts(subject);
	if (
		approval.decision !== "approved" ||
		!approval.decidedBy ||
		approval.requestedExpiresAtMs !== p.deadlineMs
	)
		return hold("approval-required");
	let promotion = await d.promotions.get(id);
	const rollbackKey = `${idempotencyKey}:restore`;
	let restoring = Boolean(
		await d.promotions.get(rollbackIdFor(d.tenant, rollbackKey)),
	);
	if (!promotion) {
		const live = await evaluate(d, p, r.stage, ctx);
		if (live.state === "held") return live;
		if (identity(live.review).id !== id) return hold("unapproved-drift");
		const started = await d.promotions.promote(
			{
				buildId: p.buildId,
				sourceCampId: r.source,
				pipeline: p.pipeline,
				node: r.nodeName,
				targets: [target],
				idempotencyKey,
				strategy: RolloutStrategy.CANARY,
				driverOnly: true,
			},
			ctx,
		);
		if (started.ok !== true) return hold("promotion-refused");
		promotion = started.value;
	}
	const start = Date.parse(promotion.requestedAt);
	if (!Number.isFinite(start)) return hold("invalid-promotion-time");
	const receipt = (state: string, routeDigest?: string) => {
		const exposureUpperBoundMs = Math.max(0, ctx.now() - start);
		return {
			state,
			promotionId: id,
			approvedBy: approval.decidedBy,
			requestedDigest: p.digest,
			priorDigest: prior.digest,
			routeDigest,
			exposureUpperBoundMs,
			withinBudget: exposureUpperBoundMs <= p.waitMs,
		};
	};
	const deadline = start + p.waitMs;
	const pause = async (wakeAt: number) => {
		const before = ctx.now();
		await d.wait(Math.min(250, Math.max(1, wakeAt - before)));
		return ctx.now() > before;
	};
	for (;;) {
		const current = await d.desired.current(target);
		const stream = await readStream(d.store, CD_STREAMS.promotion(id));
		if (stream.some((e) => e.tenant !== d.tenant))
			return hold("invalid-journal");
		const steps = foldPromotion(id, stream)?.camps.get(target)?.steps;
		const applied = steps?.get(STEP.applied)?.handle;
		const compensating =
			steps?.has(STEP.failed) === true &&
			promotion.state < PromotionState.ROLLED_BACK;
		if (!applied && !restoring && promotion.state >= PromotionState.ROLLED_BACK)
			return receipt("canary-not-applied");
		const ours = candidate(current, r, applied);
		if (
			applied &&
			!ours &&
			!restoring &&
			!compensating &&
			promotion.state < PromotionState.ROLLED_BACK
		)
			return hold("superseded");
		const health = await verified(d, target, p, ctx);
		const elapsed = ctx.now() - start;
		if (
			promotion.state === PromotionState.PROMOTED &&
			ours &&
			health?.setId === current?.setId &&
			health?.digest === p.digest
		)
			return receipt("promoted", p.digest);
		if (
			(restoring || promotion.state >= PromotionState.ROLLED_BACK) &&
			health?.digest === prior.digest &&
			health.buildId === prior.buildId &&
			health.planHash === prior.planHash
		)
			return receipt("restored", prior.digest);
		if (
			!restoring &&
			!compensating &&
			ours &&
			(promotion.state >= PromotionState.ROLLED_BACK || elapsed >= p.waitMs / 2)
		) {
			const restored = await d.promotions.rollback(
				{
					campId: target,
					toSetId: prior.setId,
					expectedCurrentSetId: applied as SetId,
					reason: "Canary health unavailable within budget",
					idempotencyKey: rollbackKey,
				},
				ctx,
			);
			if (restored.ok === true) {
				restoring = true;
				continue;
			}
			const codes = restored.reasons.map((r) => r.code);
			const uncertain = codes.includes(PROMOTION_REASON.contractUncertain);
			if (
				!(uncertain || codes.includes(PROMOTION_REASON.campHeld)) ||
				ctx.now() >= deadline ||
				ctx.signal?.aborted
			)
				return receipt("rollback-refused");
			if (uncertain)
				await d.promotions.tick(ctx, {
					promotionId: id,
					allowDriverOnly: true,
				});
			if (!(await pause(deadline))) return receipt("clock-stalled");
			promotion = (await d.promotions.get(id)) ?? promotion;
			continue;
		}
		if (ctx.now() >= deadline || ctx.signal?.aborted)
			return receipt("route-unverified");
		if (!restoring && !compensating && elapsed >= p.waitMs / 2 && !ours)
			return receipt("canary-not-applied");
		if (!restoring && promotion.state < PromotionState.PROMOTED) {
			if (!ours && !compensating) {
				const fresh = await evaluate(d, p, r.stage, ctx);
				if (fresh.state === "held" || identity(fresh.review).id !== id)
					return hold("unapproved-drift");
			}
			await d.promotions.tick(ctx, { promotionId: id, allowDriverOnly: true });
			const next = await d.promotions.get(id);
			if (!next) return receipt("promotion-unavailable");
			if (next.state !== promotion.state) {
				promotion = next;
				continue;
			}
			promotion = next;
		}
		const wakeAt =
			restoring || compensating
				? deadline
				: Math.min(deadline, start + Math.ceil(p.waitMs / 2));
		if (!(await pause(wakeAt))) return receipt("clock-stalled");
	}
}
