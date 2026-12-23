import { Story } from "@alchemy.run/domain/Story";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
	AbortStageVerification,
	ApprovalExpiryInvalid,
	ApproveBuildForStage,
	ApproveDeliveryRun,
	ApproverId,
	AutoPromotionHeld,
	BranchName,
	BuildAlias,
	BuildAliasUpdated,
	BuildAlreadyYanked,
	BuildDigest,
	BuildManuallyApproved,
	BuildNotEligibleForStage,
	BuildQualifiedInStage,
	BuildRecorded,
	BuildYanked,
	CampTargetId,
	CdBuild,
	type CdBuildCatalogState,
	CdBuildCatalogView,
	CdCampRealizer,
	CdDeliveryFlow,
	CdDeliveryRun,
	type CdDeliveryRunStatusState,
	CdDeliveryRunStatusView,
	CdPromotionId,
	CdRelease,
	CdReleaseHandlers,
	CdStage,
	CdStageConfigured,
	type CdStageStatusState,
	CdStageStatusView,
	CdVerificationGate,
	ConfigureCdStage,
	ConvergenceObservedSignal,
	DEFAULT_ORIGIN_SLOT,
	DeliveryConvergenceObserved,
	DeliveryFlowTarget,
	DeliveryPullRequestMerged,
	DeliveryPullRequestOpened,
	DeliveryRevisionCommitted,
	DeliveryRunApproved,
	DeliveryRunCompleted,
	DeliveryRunFailed,
	DeliveryRunId,
	DeliveryRunRolledBack,
	DeliveryRunStarted,
	DeliveryRunVerified,
	EpochMs,
	ExecuteCdDeliveryFlow,
	InvalidStageConfiguration,
	NonEmptyReason,
	NonNegativeCount,
	OriginSlotId,
	PositiveCount,
	PullRequestId,
	PullRequestResolvedSignal,
	PullRequestUrl,
	RealizationRef,
	RecordBuild,
	RequestStagePromotion,
	ReverifyStageBuild,
	RevisionRef,
	SetBuildAlias,
	SoakMs,
	SoakTimeNotElapsed,
	StageAutoPromotionHoldCleared,
	StageAutoPromotionHoldSet,
	StageEnteredVerifying,
	StageId,
	StagePromotionCompleted,
	StagePromotionFailed,
	StagePromotionQueued,
	StagePromotionStarted,
	StagePromotionSuperseded,
	StageReverificationStarted,
	StageVerificationAborted,
	UniqueStageList,
	UnknownOriginSlot,
	WarehouseId,
	YankBuild,
} from "../src/domain/cd/index.js";

const story = Story.make(CdRelease, {
	layer: CdReleaseHandlers,
	stub: [CdCampRealizer, CdVerificationGate, CdDeliveryFlow],
});

type CdDeliveryFlowService = Layer.Success<
	ReturnType<typeof CdDeliveryFlow.toLayer>
>;

function runDeliveryFlowConformance(
	adapterName: string,
	layer: Layer.Layer<CdDeliveryFlowService>,
) {
	describe(`CdDeliveryFlow adapter conformance: ${adapterName}`, () => {
		it("publishes, observes convergence, and rolls back a revision through the typed ExternalSystem contract", async () => {
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const flow = yield* CdDeliveryFlow;
					const published = yield* flow.publishRevision({
						deliveryRunId: DeliveryRunId.make("run-conf-1"),
						stageId: StageId.make("stage-dev"),
						campId: CampTargetId.make("camp-dev"),
						buildDigest: BuildDigest.make("sha256:conf-v1"),
						flowKind: "gitops-pull",
						flowTarget: DeliveryFlowTarget.make("gitops-engine"),
						previousRevision: null,
					});
					const rev = published.outcome.revision;
					const converged = yield* flow.observeConvergence({
						deliveryRunId: DeliveryRunId.make("run-conf-1"),
						stageId: StageId.make("stage-dev"),
						campId: CampTargetId.make("camp-dev"),
						flowKind: "gitops-pull",
						flowTarget: DeliveryFlowTarget.make("gitops-engine"),
						targetRevision: rev,
						triggerSync: false,
					});
					const rolledBack = yield* flow.rollbackRevision({
						deliveryRunId: DeliveryRunId.make("run-conf-1"),
						stageId: StageId.make("stage-dev"),
						campId: CampTargetId.make("camp-dev"),
						flowKind: "gitops-pull",
						flowTarget: DeliveryFlowTarget.make("gitops-engine"),
						targetRevision: rev,
						previousRevision: null,
						reason: NonEmptyReason.make("conformance-rollback"),
					});
					return { published, converged, rolledBack };
				})
					.pipe(Effect.provide(layer))
					.pipe(Effect.provide(RuntimeContext.phantom)),
			);

			expect(result.published.outcome.revision.length).toBeGreaterThan(0);
			expect(result.converged.observation._tag).toBe("Converged");
			expect(result.rolledBack.rolledBack).toBe(true);
		});
	});
}

describe("@hobo/iac-alchemy/domain/cd Kargo-parity and pull-based CD release model", () => {
	it("builds the complete model layer and validates its definitions", async () => {
		await Effect.runPromise(story());
	});

	it("enforces branded Kargo and pull-flow domain types and discriminated views at compile time and schema boundaries", () => {
		const checkCompileTimeConstraints = (
			buildView: CdBuildCatalogState,
			stageView: CdStageStatusState,
			runView: CdDeliveryRunStatusState,
		) => {
			// @ts-expect-error raw string is not a branded StageId
			const badStage: StageId = "prod";
			// @ts-expect-error
			const badAlias: BuildAlias = "calm-otter";
			// @ts-expect-error raw string is not a branded PullRequestUrl
			const badPrUrl: PullRequestUrl = "https://example.test/pr/1";
			// @ts-expect-error
			const unnarrowedAlias = buildView.alias;
			// @ts-expect-error activeRunId does not exist on unnarrowed CdStageStatusState
			const unnarrowedRun = stageView.activeRunId;
			// @ts-expect-error prUrl does not exist on unnarrowed CdDeliveryRunStatusState
			const unnarrowedPr = runView.prUrl;
			return [
				badStage,
				badAlias,
				badPrUrl,
				unnarrowedAlias,
				unnarrowedRun,
				unnarrowedPr,
			];
		};
		expect(checkCompileTimeConstraints).toBeTypeOf("function");

		expect(
			Exit.isFailure(Schema.decodeUnknownExit(BuildAlias)("INVALID_ALIAS")),
		).toBe(true);
		expect(
			Exit.isFailure(Schema.decodeUnknownExit(PullRequestUrl)("http://no-tls")),
		).toBe(true);
		expect(
			Exit.isFailure(Schema.decodeUnknownExit(UniqueStageList)(["dev", "dev"])),
		).toBe(true);
		expect(
			Exit.isSuccess(
				Schema.decodeUnknownExit(UniqueStageList)(["dev", "staging"]),
			),
		).toBe(true);
	});

	it("manages builds warehouse origin, alias updates, expiring manual approvals, and yanking", async () => {
		const digest = BuildDigest.make("sha256:build-bundle-1");
		const build = CdBuild.ref(digest);
		const warehouseId = WarehouseId.make("wh-core-api");
		const initialAlias = BuildAlias.make("amber-badger");
		const customAlias = BuildAlias.make("release-2026-11");
		const prodStage = StageId.make("prod");
		const approver = ApproverId.make("sre-lead");
		const t0 = EpochMs.make(1_700_000_000_000);
		const t1 = EpochMs.make(1_700_003_600_000);
		const artifact = {
			kind: "oci-image" as const,
			repository: "ghcr.io/hobo/api",
			reference: "1.4.0",
			digest,
		};

		await Effect.runPromise(
			story(
				Story.when(
					new RecordBuild({
						aggregateId: build.id,
						warehouseId,
						alias: initialAlias,
						artifacts: [artifact],
						recordedAtMs: t0,
					}),
				),
				Story.then(
					build,
					new BuildRecorded({
						warehouseId,
						alias: initialAlias,
						artifacts: [artifact],
						recordedAtMs: t0,
					}),
				),
				Story.when(
					new SetBuildAlias({ aggregateId: build.id, alias: customAlias }),
				),
				Story.then(
					build,
					new BuildAliasUpdated({
						previousAlias: initialAlias,
						alias: customAlias,
					}),
				),
				Story.when(
					new ApproveBuildForStage({
						aggregateId: build.id,
						stageId: prodStage,
						approver,
						reason: NonEmptyReason.make("bad-window"),
						approvedAtMs: t1,
						expiresAtMs: t0,
					}),
				),
				Story.rejected(
					new ApprovalExpiryInvalid({ approvedAtMs: t1, expiresAtMs: t0 }),
				),
				Story.when(
					new ApproveBuildForStage({
						aggregateId: build.id,
						stageId: prodStage,
						approver,
						reason: NonEmptyReason.make("hotfix-cve-2026"),
						approvedAtMs: t0,
						expiresAtMs: t1,
					}),
				),
				Story.then(
					build,
					new BuildManuallyApproved({
						stageId: prodStage,
						approver,
						reason: NonEmptyReason.make("hotfix-cve-2026"),
						approvedAtMs: t0,
						expiresAtMs: t1,
					}),
				),
				Story.when(
					new YankBuild({
						aggregateId: build.id,
						reason: NonEmptyReason.make("regression-found"),
						yankedAtMs: t1,
					}),
				),
				Story.then(
					build,
					new BuildYanked({
						reason: NonEmptyReason.make("regression-found"),
						yankedAtMs: t1,
					}),
				),
				Story.when(
					new SetBuildAlias({
						aggregateId: build.id,
						alias: BuildAlias.make("too-late"),
					}),
				),
				Story.rejected(
					new BuildAlreadyYanked({
						reason: NonEmptyReason.make("regression-found"),
					}),
				),
				Story.view(CdBuildCatalogView, build, {
					_tag: "Yanked",
					warehouseId,
					alias: customAlias,
					reason: NonEmptyReason.make("regression-found"),
					yankedAtMs: t1,
				}),
			),
		);
	});

	it("runs end-to-end Kargo lineage: direct pull dev stage -> soak gate -> PR-based pull prod stage with signals and qualification", async () => {
		const clockIso = "2026-11-24T00:00:00.000Z";
		const clockMs = EpochMs.make(Date.parse(clockIso));
		const soakMs = SoakMs.make(300_000);
		const afterSoakMs = EpochMs.make(clockMs + soakMs);
		const warehouseId = WarehouseId.make("wh-app");
		const digest = BuildDigest.make("sha256:app-v2");
		const alias = BuildAlias.make("swift-heron");
		const devStage = CdStage.ref(StageId.make("dev"));
		const prodStage = CdStage.ref(StageId.make("prod"));
		const build = CdBuild.ref(digest);
		const devRun = CdDeliveryRun.ref(DeliveryRunId.make("run-dev-1"));
		const prodRun = CdDeliveryRun.ref(DeliveryRunId.make("run-prod-1"));
		const devCamp = CampTargetId.make("camp-dev");
		const prodCamp = CampTargetId.make("camp-prod");
		const flowTarget = DeliveryFlowTarget.make("gitops-pull-primary");
		const devRev = RevisionRef.make("commit-dev-111");
		const prRev = RevisionRef.make("commit-pr-head-222");
		const mergeRev = RevisionRef.make("commit-prod-merge-333");
		const prId = PullRequestId.make("pr-42");
		const prUrl = PullRequestUrl.make(
			"https://git.example.test/org/repo/pull/42",
		);
		const headBranch = BranchName.make("hobo/promote/prod/run-prod-1");
		const targetRef = NonEmptyReason.make("gitops:org/repo@main");

		const devConfig = {
			warehouseId,
			upstreamStages: UniqueStageList.make([]),
			availabilityStrategy: "direct" as const,
			quorumCount: null,
			requiredSoakMs: SoakMs.make(0),
			autoPromotion: "newest" as const,
			deliveryFlow: "gitops-pull" as const,
			flowTarget,
			campId: devCamp,
			requiresApproval: false,
			implicitHealthVerification: true,
			triggerPullSync: false,
		};

		const prodConfig = {
			warehouseId: null,
			upstreamStages: UniqueStageList.make([devStage.id]),
			availabilityStrategy: "all" as const,
			quorumCount: null,
			requiredSoakMs: soakMs,
			autoPromotion: "manual" as const,
			deliveryFlow: "gitops-pr-pull" as const,
			flowTarget,
			campId: prodCamp,
			requiresApproval: true,
			implicitHealthVerification: false,
			triggerPullSync: true,
		};

		await Effect.runPromise(
			story(
				Story.clock(clockIso),
				Story.given(
					build,
					new BuildRecorded({
						warehouseId,
						alias,
						artifacts: [
							{
								kind: "oci-image",
								repository: "ghcr.io/hobo/web",
								reference: "2.0.0",
								digest,
							},
						],
						recordedAtMs: clockMs,
					}),
				),
				Story.when(
					new ConfigureCdStage({
						aggregateId: prodStage.id,
						config: {
							...prodConfig,
							availabilityStrategy: "quorum",
							quorumCount: PositiveCount.make(3),
						},
					}),
				),
				Story.rejected(
					new InvalidStageConfiguration({
						reason: NonEmptyReason.make(
							"quorum-count-exceeds-upstream-stage-count",
						),
					}),
				),
				Story.when(
					new ConfigureCdStage({ aggregateId: devStage.id, config: devConfig }),
				),
				Story.then(devStage, new CdStageConfigured({ config: devConfig })),
				Story.when(
					new ConfigureCdStage({
						aggregateId: prodStage.id,
						config: prodConfig,
					}),
				),
				Story.then(prodStage, new CdStageConfigured({ config: prodConfig })),
				Story.when(
					new RequestStagePromotion({
						aggregateId: prodStage.id,
						deliveryRunId: prodRun.id,
						buildDigest: digest,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
					}),
				),
				Story.rejected(
					new BuildNotEligibleForStage({
						buildDigest: digest,
						reason: NonEmptyReason.make(
							"upstream-qualification-insufficient:0/1",
						),
					}),
				),
				Story.when(
					new RequestStagePromotion({
						aggregateId: devStage.id,
						deliveryRunId: devRun.id,
						buildDigest: digest,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
					}),
				),
				Story.then(
					devStage,
					new StagePromotionStarted({
						deliveryRunId: devRun.id,
						buildDigest: digest,
						previousBuildDigest: null,
						previousRevision: null,
						campId: devCamp,
						deliveryFlow: "gitops-pull",
						flowTarget,
						requiresApproval: false,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.then(
					devRun,
					new DeliveryRunStarted({
						stageId: devStage.id,
						campId: devCamp,
						buildDigest: digest,
						previousRevision: null,
						flowKind: "gitops-pull",
						flowTarget,
						requiresApproval: false,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.call(CdDeliveryFlow.publishRevision, {
					deliveryRunId: devRun.id,
					stageId: devStage.id,
					campId: devCamp,
					buildDigest: digest,
					flowKind: "gitops-pull",
					flowTarget,
					previousRevision: null,
				}),
				Story.succeed(CdDeliveryFlow.publishRevision, {
					outcome: { _tag: "Committed", revision: devRev, targetRef },
				}),
				Story.then(
					devRun,
					new DeliveryRevisionCommitted({ revision: devRev, targetRef }),
				),
				Story.call(CdDeliveryFlow.observeConvergence, {
					deliveryRunId: devRun.id,
					stageId: devStage.id,
					campId: devCamp,
					flowKind: "gitops-pull",
					flowTarget,
					targetRevision: devRev,
					triggerSync: false,
				}),
				Story.succeed(CdDeliveryFlow.observeConvergence, {
					observation: {
						_tag: "Converged",
						appliedRevision: devRev,
						summary: NonEmptyReason.make("pull-engine-synced-and-healthy"),
					},
				}),
				Story.then(
					devRun,
					new DeliveryConvergenceObserved({
						appliedRevision: devRev,
						outOfSyncCount: NonNegativeCount.make(0),
						summary: NonEmptyReason.make("pull-engine-synced-and-healthy"),
					}),
					new DeliveryRunVerified({
						passed: true,
						implicit: true,
						summary: NonEmptyReason.make("pull-engine-synced-and-healthy"),
						verifiedAtMs: clockMs,
					}),
					new DeliveryRunCompleted({
						stageId: devStage.id,
						buildDigest: digest,
						appliedRevision: devRev,
						qualifiedAtMs: clockMs,
						summary: NonEmptyReason.make("pull-engine-synced-and-healthy"),
					}),
				),
				Story.then(
					build,
					new BuildQualifiedInStage({
						stageId: devStage.id,
						deliveryRunId: devRun.id,
						qualifiedAtMs: clockMs,
						summary: NonEmptyReason.make("pull-engine-synced-and-healthy"),
					}),
				),
				Story.then(
					devStage,
					new StageEnteredVerifying({
						deliveryRunId: devRun.id,
						buildDigest: digest,
					}),
					new StagePromotionCompleted({
						deliveryRunId: devRun.id,
						buildDigest: digest,
						appliedRevision: devRev,
						qualifiedAtMs: clockMs,
						summary: NonEmptyReason.make("pull-engine-synced-and-healthy"),
					}),
				),
				Story.when(
					new RequestStagePromotion({
						aggregateId: prodStage.id,
						deliveryRunId: prodRun.id,
						buildDigest: digest,
						nowMs: EpochMs.make(clockMs + 60_000),
						upstreamQualifications: [
							{ stageId: devStage.id, qualifiedAtMs: clockMs },
						],
						manualApprovalExpiresAtMs: null,
					}),
				),
				Story.rejected(
					new SoakTimeNotElapsed({
						buildDigest: digest,
						earliestEligibleAtMs: afterSoakMs,
						nowMs: EpochMs.make(clockMs + 60_000),
					}),
				),
				Story.advance("5 minutes"),
				Story.when(
					new RequestStagePromotion({
						aggregateId: prodStage.id,
						deliveryRunId: prodRun.id,
						buildDigest: digest,
						nowMs: afterSoakMs,
						upstreamQualifications: [
							{ stageId: devStage.id, qualifiedAtMs: clockMs },
						],
						manualApprovalExpiresAtMs: null,
					}),
				),
				Story.then(
					prodStage,
					new StagePromotionStarted({
						deliveryRunId: prodRun.id,
						buildDigest: digest,
						previousBuildDigest: null,
						previousRevision: null,
						campId: prodCamp,
						deliveryFlow: "gitops-pr-pull",
						flowTarget,
						requiresApproval: true,
						implicitHealthVerification: false,
						triggerPullSync: true,
						requestedAtMs: afterSoakMs,
					}),
				),
				Story.then(
					prodRun,
					new DeliveryRunStarted({
						stageId: prodStage.id,
						campId: prodCamp,
						buildDigest: digest,
						previousRevision: null,
						flowKind: "gitops-pr-pull",
						flowTarget,
						requiresApproval: true,
						implicitHealthVerification: false,
						triggerPullSync: true,
						requestedAtMs: afterSoakMs,
					}),
				),
				Story.view(CdDeliveryRunStatusView, prodRun, {
					_tag: "PendingApproval",
					stageId: prodStage.id,
					campId: prodCamp,
					buildDigest: digest,
					flowKind: "gitops-pr-pull",
					flowTarget,
				}),
				Story.when(
					new ApproveDeliveryRun({
						aggregateId: prodRun.id,
						approver: ApproverId.make("release-mgr"),
					}),
				),
				Story.then(
					prodRun,
					new DeliveryRunApproved({
						approver: ApproverId.make("release-mgr"),
						stageId: prodStage.id,
						campId: prodCamp,
						buildDigest: digest,
						previousRevision: null,
						flowKind: "gitops-pr-pull",
						flowTarget,
						implicitHealthVerification: false,
						triggerPullSync: true,
						requestedAtMs: afterSoakMs,
					}),
				),
				Story.call(CdDeliveryFlow.publishRevision, {
					deliveryRunId: prodRun.id,
					stageId: prodStage.id,
					campId: prodCamp,
					buildDigest: digest,
					flowKind: "gitops-pr-pull",
					flowTarget,
					previousRevision: null,
				}),
				Story.succeed(CdDeliveryFlow.publishRevision, {
					outcome: {
						_tag: "PullRequestOpened",
						revision: prRev,
						prId,
						prUrl,
						headBranch,
						targetRef,
					},
				}),
				Story.then(
					prodRun,
					new DeliveryPullRequestOpened({
						revision: prRev,
						prId,
						prUrl,
						headBranch,
						targetRef,
					}),
				),
				Story.call(CdDeliveryFlow.observePullRequest, {
					deliveryRunId: prodRun.id,
					flowKind: "gitops-pr-pull",
					flowTarget,
					prId,
					targetRef,
				}),
				Story.succeed(CdDeliveryFlow.observePullRequest, {
					observation: {
						_tag: "Open",
						summary: NonEmptyReason.make("awaiting-pr-approval"),
					},
				}),
				Story.view(CdDeliveryRunStatusView, prodRun, {
					_tag: "AwaitingPullRequest",
					stageId: prodStage.id,
					campId: prodCamp,
					buildDigest: digest,
					flowKind: "gitops-pr-pull",
					flowTarget,
					prId,
					prUrl,
					headBranch,
				}),
				Story.signal(
					ExecuteCdDeliveryFlow,
					prodRun,
					PullRequestResolvedSignal,
					{
						_tag: "Merged",
						mergeRevision: mergeRev,
						summary: NonEmptyReason.make("pr-42-merged"),
					},
				),
				Story.then(
					prodRun,
					new DeliveryPullRequestMerged({
						prId,
						mergeRevision: mergeRev,
						summary: NonEmptyReason.make("pr-42-merged"),
					}),
				),
				Story.call(CdDeliveryFlow.observeConvergence, {
					deliveryRunId: prodRun.id,
					stageId: prodStage.id,
					campId: prodCamp,
					flowKind: "gitops-pr-pull",
					flowTarget,
					targetRevision: mergeRev,
					triggerSync: true,
				}),
				Story.succeed(CdDeliveryFlow.observeConvergence, {
					observation: {
						_tag: "Converging",
						appliedRevision: devRev,
						outOfSyncCount: NonNegativeCount.make(2),
						summary: NonEmptyReason.make("syncing-2-resources"),
					},
				}),
				Story.view(CdDeliveryRunStatusView, prodRun, {
					_tag: "AwaitingConvergence",
					stageId: prodStage.id,
					campId: prodCamp,
					buildDigest: digest,
					flowKind: "gitops-pr-pull",
					flowTarget,
					targetRevision: mergeRev,
					prId,
				}),
				Story.signal(
					ExecuteCdDeliveryFlow,
					prodRun,
					ConvergenceObservedSignal,
					{
						_tag: "Converged",
						appliedRevision: mergeRev,
						summary: NonEmptyReason.make("all-apps-synced-healthy"),
					},
				),
				Story.then(
					prodRun,
					new DeliveryConvergenceObserved({
						appliedRevision: mergeRev,
						outOfSyncCount: NonNegativeCount.make(0),
						summary: NonEmptyReason.make("all-apps-synced-healthy"),
					}),
				),
				Story.then(
					prodStage,
					new StageEnteredVerifying({
						deliveryRunId: prodRun.id,
						buildDigest: digest,
					}),
				),
				Story.call(CdVerificationGate.evaluate, {
					promotionId: CdPromotionId.make(prodRun.id),
					campId: prodCamp,
					realizationRef: RealizationRef.make(mergeRev),
				}),
				Story.succeed(CdVerificationGate.evaluate, {
					passed: true,
					summary: NonEmptyReason.make("prod-slo-green"),
				}),
				Story.then(
					prodRun,
					new DeliveryRunVerified({
						passed: true,
						implicit: false,
						summary: NonEmptyReason.make("prod-slo-green"),
						verifiedAtMs: afterSoakMs,
					}),
					new DeliveryRunCompleted({
						stageId: prodStage.id,
						buildDigest: digest,
						appliedRevision: mergeRev,
						qualifiedAtMs: afterSoakMs,
						summary: NonEmptyReason.make("prod-slo-green"),
					}),
				),
				Story.then(
					build,
					new BuildQualifiedInStage({
						stageId: prodStage.id,
						deliveryRunId: prodRun.id,
						qualifiedAtMs: afterSoakMs,
						summary: NonEmptyReason.make("prod-slo-green"),
					}),
				),
				Story.then(
					prodStage,
					new StagePromotionCompleted({
						deliveryRunId: prodRun.id,
						buildDigest: digest,
						appliedRevision: mergeRev,
						qualifiedAtMs: afterSoakMs,
						summary: NonEmptyReason.make("prod-slo-green"),
					}),
				),
				Story.view(CdDeliveryRunStatusView, prodRun, {
					_tag: "Completed",
					stageId: prodStage.id,
					campId: prodCamp,
					buildDigest: digest,
					flowKind: "gitops-pr-pull",
					flowTarget,
					appliedRevision: mergeRev,
					qualifiedAtMs: afterSoakMs,
					summary: NonEmptyReason.make("prod-slo-green"),
				}),
				Story.view(CdStageStatusView, prodStage, {
					_tag: "Idle",
					config: prodConfig,
					currentBuildDigest: digest,
					currentVerified: true,
					lastVerifiedAtMs: afterSoakMs,
				}),
			),
		);
	});

	it("fails closed when a promotion PR is closed without merge and rolls back on degraded convergence", async () => {
		const clockIso = "2026-11-24T01:00:00.000Z";
		const clockMs = EpochMs.make(Date.parse(clockIso));
		const stage = CdStage.ref(StageId.make("staging"));
		const campId = CampTargetId.make("camp-staging");
		const flowTarget = DeliveryFlowTarget.make("gitops-pull-primary");
		const digest = BuildDigest.make("sha256:app-v3");
		const prClosedRun = CdDeliveryRun.ref(DeliveryRunId.make("run-pr-closed"));
		const degradedRun = CdDeliveryRun.ref(DeliveryRunId.make("run-degraded"));
		const targetRef = NonEmptyReason.make("gitops:org/repo@staging");
		const prId = PullRequestId.make("pr-99");
		const prUrl = PullRequestUrl.make(
			"https://git.example.test/org/repo/pull/99",
		);
		const headBranch = BranchName.make("hobo/promote/staging/run-pr-closed");
		const rev1 = RevisionRef.make("commit-pr-99");
		const rev2 = RevisionRef.make("commit-bad-222");
		const rollbackRev = RevisionRef.make("commit-revert-333");

		const stageConfig = {
			warehouseId: WarehouseId.make("wh-app"),
			upstreamStages: UniqueStageList.make([]),
			availabilityStrategy: "direct" as const,
			quorumCount: null,
			requiredSoakMs: SoakMs.make(0),
			autoPromotion: "newest" as const,
			deliveryFlow: "gitops-pr-pull" as const,
			flowTarget,
			campId,
			requiresApproval: false,
			implicitHealthVerification: true,
			triggerPullSync: false,
		};

		await Effect.runPromise(
			story(
				Story.clock(clockIso),
				Story.given(stage, new CdStageConfigured({ config: stageConfig })),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: prClosedRun.id,
						buildDigest: digest,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
					}),
				),
				Story.then(
					stage,
					new StagePromotionStarted({
						deliveryRunId: prClosedRun.id,
						buildDigest: digest,
						previousBuildDigest: null,
						previousRevision: null,
						campId,
						deliveryFlow: "gitops-pr-pull",
						flowTarget,
						requiresApproval: false,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.then(
					prClosedRun,
					new DeliveryRunStarted({
						stageId: stage.id,
						campId,
						buildDigest: digest,
						previousRevision: null,
						flowKind: "gitops-pr-pull",
						flowTarget,
						requiresApproval: false,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.call(CdDeliveryFlow.publishRevision, {
					deliveryRunId: prClosedRun.id,
					stageId: stage.id,
					campId,
					buildDigest: digest,
					flowKind: "gitops-pr-pull",
					flowTarget,
					previousRevision: null,
				}),
				Story.succeed(CdDeliveryFlow.publishRevision, {
					outcome: {
						_tag: "PullRequestOpened",
						revision: rev1,
						prId,
						prUrl,
						headBranch,
						targetRef,
					},
				}),
				Story.then(
					prClosedRun,
					new DeliveryPullRequestOpened({
						revision: rev1,
						prId,
						prUrl,
						headBranch,
						targetRef,
					}),
				),
				Story.call(CdDeliveryFlow.observePullRequest, {
					deliveryRunId: prClosedRun.id,
					flowKind: "gitops-pr-pull",
					flowTarget,
					prId,
					targetRef,
				}),
				Story.succeed(CdDeliveryFlow.observePullRequest, {
					observation: {
						_tag: "Closed",
						summary: NonEmptyReason.make("pr-rejected-by-reviewer"),
					},
				}),
				Story.then(
					prClosedRun,
					new DeliveryRunFailed({
						stageId: stage.id,
						buildDigest: digest,
						reason: NonEmptyReason.make(
							"pull-request-not-merged:pr-rejected-by-reviewer",
						),
					}),
				),
				Story.then(
					stage,
					new StagePromotionFailed({
						deliveryRunId: prClosedRun.id,
						buildDigest: digest,
						reason: NonEmptyReason.make(
							"pull-request-not-merged:pr-rejected-by-reviewer",
						),
					}),
				),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: degradedRun.id,
						buildDigest: digest,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
					}),
				),
				Story.then(
					stage,
					new StagePromotionStarted({
						deliveryRunId: degradedRun.id,
						buildDigest: digest,
						previousBuildDigest: null,
						previousRevision: null,
						campId,
						deliveryFlow: "gitops-pr-pull",
						flowTarget,
						requiresApproval: false,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.then(
					degradedRun,
					new DeliveryRunStarted({
						stageId: stage.id,
						campId,
						buildDigest: digest,
						previousRevision: null,
						flowKind: "gitops-pr-pull",
						flowTarget,
						requiresApproval: false,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.call(CdDeliveryFlow.publishRevision, {
					deliveryRunId: degradedRun.id,
					stageId: stage.id,
					campId,
					buildDigest: digest,
					flowKind: "gitops-pr-pull",
					flowTarget,
					previousRevision: null,
				}),
				Story.succeed(CdDeliveryFlow.publishRevision, {
					outcome: { _tag: "Committed", revision: rev2, targetRef },
				}),
				Story.then(
					degradedRun,
					new DeliveryRevisionCommitted({ revision: rev2, targetRef }),
				),
				Story.call(CdDeliveryFlow.observeConvergence, {
					deliveryRunId: degradedRun.id,
					stageId: stage.id,
					campId,
					flowKind: "gitops-pr-pull",
					flowTarget,
					targetRevision: rev2,
					triggerSync: false,
				}),
				Story.succeed(CdDeliveryFlow.observeConvergence, {
					observation: {
						_tag: "Degraded",
						appliedRevision: rev2,
						outOfSyncCount: NonNegativeCount.make(1),
						summary: NonEmptyReason.make("crashloopbackoff"),
					},
				}),
				Story.call(CdDeliveryFlow.rollbackRevision, {
					deliveryRunId: degradedRun.id,
					stageId: stage.id,
					campId,
					flowKind: "gitops-pr-pull",
					flowTarget,
					targetRevision: rev2,
					previousRevision: null,
					reason: NonEmptyReason.make(
						"pull-convergence-degraded:crashloopbackoff",
					),
				}),
				Story.succeed(CdDeliveryFlow.rollbackRevision, {
					rolledBack: true,
					rollbackRevision: rollbackRev,
					summary: NonEmptyReason.make("reverted-manifest-commit"),
				}),
				Story.then(
					degradedRun,
					new DeliveryRunRolledBack({
						stageId: stage.id,
						buildDigest: digest,
						rollbackRevision: rollbackRev,
						reason: NonEmptyReason.make(
							"pull-convergence-degraded:crashloopbackoff",
						),
					}),
				),
				Story.then(
					stage,
					new StagePromotionFailed({
						deliveryRunId: degradedRun.id,
						buildDigest: digest,
						reason: NonEmptyReason.make(
							"pull-convergence-degraded:crashloopbackoff",
						),
					}),
				),
				Story.view(CdDeliveryRunStatusView, degradedRun, {
					_tag: "RolledBack",
					stageId: stage.id,
					campId,
					buildDigest: digest,
					flowKind: "gitops-pr-pull",
					flowTarget,
					rollbackRevision: rollbackRev,
					reason: NonEmptyReason.make(
						"pull-convergence-degraded:crashloopbackoff",
					),
				}),
			),
		);
	});

	it("supersedes queued builds while Stage is active and supports re-verification and abort", async () => {
		const clockIso = "2026-11-24T02:00:00.000Z";
		const clockMs = EpochMs.make(Date.parse(clockIso));
		const stage = CdStage.ref(StageId.make("canary"));
		const campId = CampTargetId.make("camp-canary");
		const flowTarget = DeliveryFlowTarget.make("gitops-pull-primary");
		const d1 = BuildDigest.make("sha256:f1");
		const d2 = BuildDigest.make("sha256:f2");
		const d3 = BuildDigest.make("sha256:f3");
		const r1 = CdDeliveryRun.ref(DeliveryRunId.make("run-1"));
		const r2 = DeliveryRunId.make("run-2");
		const r3 = CdDeliveryRun.ref(DeliveryRunId.make("run-3"));
		const reverifyId = DeliveryRunId.make("reverify-1");
		const rev1 = RevisionRef.make("rev-1");
		const rev3 = RevisionRef.make("rev-3");
		const targetRef = NonEmptyReason.make("gitops:org/repo@canary");

		const stageConfig = {
			warehouseId: WarehouseId.make("wh-app"),
			upstreamStages: UniqueStageList.make([]),
			availabilityStrategy: "direct" as const,
			quorumCount: null,
			requiredSoakMs: SoakMs.make(0),
			autoPromotion: "newest" as const,
			deliveryFlow: "gitops-pull" as const,
			flowTarget,
			campId,
			requiresApproval: true,
			implicitHealthVerification: true,
			triggerPullSync: false,
		};

		await Effect.runPromise(
			story(
				Story.clock(clockIso),
				Story.given(stage, new CdStageConfigured({ config: stageConfig })),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: r1.id,
						buildDigest: d1,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
					}),
				),
				Story.then(
					stage,
					new StagePromotionStarted({
						deliveryRunId: r1.id,
						buildDigest: d1,
						previousBuildDigest: null,
						previousRevision: null,
						campId,
						deliveryFlow: "gitops-pull",
						flowTarget,
						requiresApproval: true,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.then(
					r1,
					new DeliveryRunStarted({
						stageId: stage.id,
						campId,
						buildDigest: d1,
						previousRevision: null,
						flowKind: "gitops-pull",
						flowTarget,
						requiresApproval: true,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: r2,
						buildDigest: d2,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
					}),
				),
				Story.then(
					stage,
					new StagePromotionQueued({
						deliveryRunId: r2,
						buildDigest: d2,
						requestedAtMs: clockMs,
					}),
				),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: r3.id,
						buildDigest: d3,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
					}),
				),
				Story.then(
					stage,
					new StagePromotionSuperseded({
						supersededRunId: r2,
						supersededBuildDigest: d2,
						replacementRunId: r3.id,
						replacementBuildDigest: d3,
					}),
					new StagePromotionQueued({
						deliveryRunId: r3.id,
						buildDigest: d3,
						requestedAtMs: clockMs,
					}),
				),
				Story.when(
					new ApproveDeliveryRun({
						aggregateId: r1.id,
						approver: ApproverId.make("ops"),
					}),
				),
				Story.then(
					r1,
					new DeliveryRunApproved({
						approver: ApproverId.make("ops"),
						stageId: stage.id,
						campId,
						buildDigest: d1,
						previousRevision: null,
						flowKind: "gitops-pull",
						flowTarget,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.call(CdDeliveryFlow.publishRevision, {
					deliveryRunId: r1.id,
					stageId: stage.id,
					campId,
					buildDigest: d1,
					flowKind: "gitops-pull",
					flowTarget,
					previousRevision: null,
				}),
				Story.succeed(CdDeliveryFlow.publishRevision, {
					outcome: { _tag: "Committed", revision: rev1, targetRef },
				}),
				Story.then(
					r1,
					new DeliveryRevisionCommitted({ revision: rev1, targetRef }),
				),
				Story.call(CdDeliveryFlow.observeConvergence, {
					deliveryRunId: r1.id,
					stageId: stage.id,
					campId,
					flowKind: "gitops-pull",
					flowTarget,
					targetRevision: rev1,
					triggerSync: false,
				}),
				Story.succeed(CdDeliveryFlow.observeConvergence, {
					observation: {
						_tag: "Converged",
						appliedRevision: rev1,
						summary: NonEmptyReason.make("r1-healthy"),
					},
				}),
				Story.then(
					r1,
					new DeliveryConvergenceObserved({
						appliedRevision: rev1,
						outOfSyncCount: NonNegativeCount.make(0),
						summary: NonEmptyReason.make("r1-healthy"),
					}),
					new DeliveryRunVerified({
						passed: true,
						implicit: true,
						summary: NonEmptyReason.make("r1-healthy"),
						verifiedAtMs: clockMs,
					}),
					new DeliveryRunCompleted({
						stageId: stage.id,
						buildDigest: d1,
						appliedRevision: rev1,
						qualifiedAtMs: clockMs,
						summary: NonEmptyReason.make("r1-healthy"),
					}),
				),
				Story.then(
					stage,
					new StageEnteredVerifying({
						deliveryRunId: r1.id,
						buildDigest: d1,
					}),
					new StagePromotionCompleted({
						deliveryRunId: r1.id,
						buildDigest: d1,
						appliedRevision: rev1,
						qualifiedAtMs: clockMs,
						summary: NonEmptyReason.make("r1-healthy"),
					}),
					new StagePromotionStarted({
						deliveryRunId: r3.id,
						buildDigest: d3,
						previousBuildDigest: d1,
						previousRevision: rev1,
						campId,
						deliveryFlow: "gitops-pull",
						flowTarget,
						requiresApproval: true,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.then(
					r3,
					new DeliveryRunStarted({
						stageId: stage.id,
						campId,
						buildDigest: d3,
						previousRevision: rev1,
						flowKind: "gitops-pull",
						flowTarget,
						requiresApproval: true,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.view(CdDeliveryRunStatusView, r3, {
					_tag: "PendingApproval",
					stageId: stage.id,
					campId,
					buildDigest: d3,
					flowKind: "gitops-pull",
					flowTarget,
				}),
				Story.when(
					new ApproveDeliveryRun({
						aggregateId: r3.id,
						approver: ApproverId.make("ops"),
					}),
				),
				Story.then(
					r3,
					new DeliveryRunApproved({
						approver: ApproverId.make("ops"),
						stageId: stage.id,
						campId,
						buildDigest: d3,
						previousRevision: rev1,
						flowKind: "gitops-pull",
						flowTarget,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.call(CdDeliveryFlow.publishRevision, {
					deliveryRunId: r3.id,
					stageId: stage.id,
					campId,
					buildDigest: d3,
					flowKind: "gitops-pull",
					flowTarget,
					previousRevision: rev1,
				}),
				Story.succeed(CdDeliveryFlow.publishRevision, {
					outcome: { _tag: "Committed", revision: rev3, targetRef },
				}),
				Story.then(
					r3,
					new DeliveryRevisionCommitted({ revision: rev3, targetRef }),
				),
				Story.call(CdDeliveryFlow.observeConvergence, {
					deliveryRunId: r3.id,
					stageId: stage.id,
					campId,
					flowKind: "gitops-pull",
					flowTarget,
					targetRevision: rev3,
					triggerSync: false,
				}),
				Story.succeed(CdDeliveryFlow.observeConvergence, {
					observation: {
						_tag: "Converged",
						appliedRevision: rev3,
						summary: NonEmptyReason.make("r3-healthy"),
					},
				}),
				Story.then(
					r3,
					new DeliveryConvergenceObserved({
						appliedRevision: rev3,
						outOfSyncCount: NonNegativeCount.make(0),
						summary: NonEmptyReason.make("r3-healthy"),
					}),
					new DeliveryRunVerified({
						passed: true,
						implicit: true,
						summary: NonEmptyReason.make("r3-healthy"),
						verifiedAtMs: clockMs,
					}),
					new DeliveryRunCompleted({
						stageId: stage.id,
						buildDigest: d3,
						appliedRevision: rev3,
						qualifiedAtMs: clockMs,
						summary: NonEmptyReason.make("r3-healthy"),
					}),
				),
				Story.then(
					stage,
					new StageEnteredVerifying({
						deliveryRunId: r3.id,
						buildDigest: d3,
					}),
					new StagePromotionCompleted({
						deliveryRunId: r3.id,
						buildDigest: d3,
						appliedRevision: rev3,
						qualifiedAtMs: clockMs,
						summary: NonEmptyReason.make("r3-healthy"),
					}),
				),
				Story.when(
					new ReverifyStageBuild({
						aggregateId: stage.id,
						deliveryRunId: reverifyId,
						nowMs: clockMs,
					}),
				),
				Story.then(
					stage,
					new StageReverificationStarted({
						deliveryRunId: reverifyId,
						buildDigest: d3,
						campId,
						flowTarget,
						startedAtMs: clockMs,
					}),
				),
				Story.view(CdStageStatusView, stage, {
					_tag: "Verifying",
					config: stageConfig,
					activeRunId: reverifyId,
					activeBuildDigest: d3,
					currentBuildDigest: d3,
					currentVerified: true,
					lastVerifiedAtMs: clockMs,
					pending: null,
				}),
				Story.when(
					new AbortStageVerification({
						aggregateId: stage.id,
						reason: NonEmptyReason.make("operator-cancelled-reverify"),
					}),
				),
				Story.then(
					stage,
					new StageVerificationAborted({
						deliveryRunId: reverifyId,
						buildDigest: d3,
						reason: NonEmptyReason.make("operator-cancelled-reverify"),
					}),
				),
				Story.view(CdStageStatusView, stage, {
					_tag: "Idle",
					config: stageConfig,
					currentBuildDigest: d3,
					currentVerified: false,
					lastVerifiedAtMs: clockMs,
				}),
			),
		);
	});

	runDeliveryFlowConformance(
		"stateless-pull-stub",
		CdDeliveryFlow.toLayer(
			Effect.succeed({
				publishRevision: ({ deliveryRunId }) =>
					Effect.succeed({
						outcome: {
							_tag: "Committed" as const,
							revision: RevisionRef.make(`rev:${deliveryRunId}`),
							targetRef: NonEmptyReason.make("gitops:stub"),
						},
					}),
				observePullRequest: () =>
					Effect.succeed({
						observation: {
							_tag: "Merged" as const,
							mergeRevision: RevisionRef.make("rev:merged"),
							summary: NonEmptyReason.make("merged"),
						},
					}),
				observeConvergence: ({ targetRevision }) =>
					Effect.succeed({
						observation: {
							_tag: "Converged" as const,
							appliedRevision: targetRevision,
							summary: NonEmptyReason.make("healthy"),
						},
					}),
				rollbackRevision: ({ targetRevision }) =>
					Effect.succeed({
						rolledBack: true,
						rollbackRevision: RevisionRef.make(`revert:${targetRevision}`),
						summary: NonEmptyReason.make("rolled-back"),
					}),
			}),
		),
	);

	it("fails closed with ExternalSystemSchemaError when CdDeliveryFlow returns schema-drifting data", async () => {
		const DriftedFlow = CdDeliveryFlow.toLayer(
			Effect.succeed({
				publishRevision: () =>
					Effect.sync(() =>
						JSON.parse('{"outcome":{"_tag":"Committed","revision":""}}'),
					),
				observePullRequest: () =>
					Effect.sync(() =>
						JSON.parse('{"observation":{"_tag":"Open","summary":""}}'),
					),
				observeConvergence: () =>
					Effect.sync(() =>
						JSON.parse(
							'{"observation":{"_tag":"Converged","appliedRevision":""}}',
						),
					),
				rollbackRevision: () =>
					Effect.sync(() =>
						JSON.parse(
							'{"rolledBack":true,"rollbackRevision":null,"summary":""}',
						),
					),
			}),
		);

		const exit = await Effect.runPromiseExit(
			Effect.gen(function* () {
				const flow = yield* CdDeliveryFlow;
				return yield* flow.publishRevision({
					deliveryRunId: DeliveryRunId.make("run-drift"),
					stageId: StageId.make("dev"),
					campId: CampTargetId.make("camp-drift"),
					buildDigest: BuildDigest.make("sha256:drift"),
					flowKind: "gitops-pull",
					flowTarget: DeliveryFlowTarget.make("gitops-engine"),
					previousRevision: null,
				});
			})
				.pipe(Effect.provide(DriftedFlow))
				.pipe(Effect.provide(RuntimeContext.phantom)),
		);

		expect(Exit.isFailure(exit)).toBe(true);
	});

	it("enforces Kargo auto-promotion holds on manual non-candidate pins and clears only when latest candidate is manually promoted", () => {
		const clockMs = EpochMs.make(1_700_050_000_000);
		const stage = CdStage.ref(StageId.make("staging-holds"));
		const campId = CampTargetId.make("camp-staging-holds");
		const warehouseId = WarehouseId.make("wh-holds");
		const flowTarget = DeliveryFlowTarget.make("argo-staging");
		const olderDigest = BuildDigest.make("sha256:holds-v1");
		const latestDigest = BuildDigest.make("sha256:holds-v2");
		const pinRun = CdDeliveryRun.ref(DeliveryRunId.make("run-holds-pin"));
		const blockedRun = CdDeliveryRun.ref(
			DeliveryRunId.make("run-holds-blocked"),
		);
		const clearRun = CdDeliveryRun.ref(DeliveryRunId.make("run-holds-clear"));
		const autoRun = CdDeliveryRun.ref(DeliveryRunId.make("run-holds-auto"));
		const targetRef = NonEmptyReason.make("gitops:staging@main");
		const summary = NonEmptyReason.make("synced");

		const config = {
			warehouseId,
			upstreamStages: UniqueStageList.make([]),
			availabilityStrategy: "direct" as const,
			quorumCount: null,
			requiredSoakMs: SoakMs.make(0),
			autoPromotion: "newest" as const,
			deliveryFlow: "gitops-pull" as const,
			flowTarget,
			campId,
			requiresApproval: false,
			implicitHealthVerification: true,
			triggerPullSync: false,
		};

		interface DirectStartedFields {
			deliveryRunId: DeliveryRunId;
			buildDigest: BuildDigest;
			previousBuildDigest: BuildDigest | null;
			previousRevision: RevisionRef | null;
			campId: CampTargetId;
			deliveryFlow: "gitops-pull";
			flowTarget: DeliveryFlowTarget;
			requiresApproval: boolean;
			implicitHealthVerification: boolean;
			triggerPullSync: boolean;
			requestedAtMs: EpochMs;
			trigger?: "auto";
			isLatestCandidate?: boolean;
		}

		const driveDirectSuccess = (input: {
			readonly run: typeof pinRun;
			readonly digest: BuildDigest;
			readonly prevDigest: BuildDigest | null;
			readonly prevRev: RevisionRef | null;
			readonly rev: RevisionRef;
			readonly trigger?: "manual" | "auto";
			readonly isLatestCandidate?: boolean;
			readonly holdEvent?:
				| StageAutoPromotionHoldSet
				| StageAutoPromotionHoldCleared;
		}) => {
			const startedFields: DirectStartedFields = {
				deliveryRunId: input.run.id,
				buildDigest: input.digest,
				previousBuildDigest: input.prevDigest,
				previousRevision: input.prevRev,
				campId,
				deliveryFlow: "gitops-pull",
				flowTarget,
				requiresApproval: false,
				implicitHealthVerification: true,
				triggerPullSync: false,
				requestedAtMs: clockMs,
			};
			if (input.trigger === "auto") startedFields.trigger = "auto";
			if (input.isLatestCandidate === false) {
				startedFields.isLatestCandidate = false;
			}
			return [
				Story.then(stage, new StagePromotionStarted(startedFields)),
				Story.then(
					input.run,
					new DeliveryRunStarted({
						stageId: stage.id,
						campId,
						buildDigest: input.digest,
						previousRevision: input.prevRev,
						flowKind: "gitops-pull",
						flowTarget,
						requiresApproval: false,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.call(CdDeliveryFlow.publishRevision, {
					deliveryRunId: input.run.id,
					stageId: stage.id,
					campId,
					buildDigest: input.digest,
					flowKind: "gitops-pull",
					flowTarget,
					previousRevision: input.prevRev,
				}),
				Story.succeed(CdDeliveryFlow.publishRevision, {
					outcome: {
						_tag: "Committed",
						revision: input.rev,
						targetRef,
					},
				}),
				Story.then(
					input.run,
					new DeliveryRevisionCommitted({ revision: input.rev, targetRef }),
				),
				Story.call(CdDeliveryFlow.observeConvergence, {
					deliveryRunId: input.run.id,
					stageId: stage.id,
					campId,
					flowKind: "gitops-pull",
					flowTarget,
					targetRevision: input.rev,
					triggerSync: false,
				}),
				Story.succeed(CdDeliveryFlow.observeConvergence, {
					observation: {
						_tag: "Converged",
						appliedRevision: input.rev,
						summary,
					},
				}),
				Story.then(
					input.run,
					new DeliveryConvergenceObserved({
						appliedRevision: input.rev,
						outOfSyncCount: NonNegativeCount.make(0),
						summary,
					}),
					new DeliveryRunVerified({
						passed: true,
						implicit: true,
						summary,
						verifiedAtMs: clockMs,
					}),
					new DeliveryRunCompleted({
						stageId: stage.id,
						buildDigest: input.digest,
						appliedRevision: input.rev,
						qualifiedAtMs: clockMs,
						summary,
					}),
				),
				Story.then(
					CdBuild.ref(input.digest),
					new BuildQualifiedInStage({
						stageId: stage.id,
						deliveryRunId: input.run.id,
						qualifiedAtMs: clockMs,
						summary,
					}),
				),
				Story.then(
					stage,
					new StageEnteredVerifying({
						deliveryRunId: input.run.id,
						buildDigest: input.digest,
					}),
					new StagePromotionCompleted({
						deliveryRunId: input.run.id,
						buildDigest: input.digest,
						appliedRevision: input.rev,
						qualifiedAtMs: clockMs,
						summary,
					}),
					...(input.holdEvent !== undefined ? [input.holdEvent] : []),
				),
			];
		};

		return Effect.runPromise(
			story(
				Story.given(
					CdBuild.ref(olderDigest),
					new BuildRecorded({
						warehouseId,
						alias: BuildAlias.make("holds-v1"),
						artifacts: [
							{
								kind: "oci-image",
								repository: "ghcr.io/hobo/app",
								reference: "1.0.0",
								digest: olderDigest,
							},
						],
						recordedAtMs: clockMs,
					}),
				),
				Story.given(
					CdBuild.ref(latestDigest),
					new BuildRecorded({
						warehouseId,
						alias: BuildAlias.make("holds-v2"),
						artifacts: [
							{
								kind: "oci-image",
								repository: "ghcr.io/hobo/app",
								reference: "2.0.0",
								digest: latestDigest,
							},
						],
						recordedAtMs: clockMs,
					}),
				),
				Story.given(stage, new CdStageConfigured({ config })),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: pinRun.id,
						buildDigest: olderDigest,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
						trigger: "manual",
						isLatestCandidate: false,
					}),
				),
				...driveDirectSuccess({
					run: pinRun,
					digest: olderDigest,
					prevDigest: null,
					prevRev: null,
					rev: RevisionRef.make("rev-pin-1"),
					isLatestCandidate: false,
					holdEvent: new StageAutoPromotionHoldSet({
						originSlot: DEFAULT_ORIGIN_SLOT,
						buildDigest: olderDigest,
						deliveryRunId: pinRun.id,
					}),
				}),
				Story.view(CdStageStatusView, stage, {
					_tag: "Idle",
					config,
					currentBuildDigest: olderDigest,
					currentVerified: true,
					lastVerifiedAtMs: clockMs,
					slots: [
						{
							slotId: DEFAULT_ORIGIN_SLOT,
							currentBuildDigest: olderDigest,
							autoPromotionHeld: true,
							heldBuildDigest: olderDigest,
							lastVerifiedAtMs: clockMs,
						},
					],
				} satisfies CdStageStatusState),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: blockedRun.id,
						buildDigest: latestDigest,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
						trigger: "auto",
						isLatestCandidate: true,
					}),
				),
				Story.rejected(
					new AutoPromotionHeld({
						originSlot: DEFAULT_ORIGIN_SLOT,
						heldBuildDigest: olderDigest,
						reason: NonEmptyReason.make("auto-promotion-held-by-manual-pin"),
					}),
				),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: clearRun.id,
						buildDigest: latestDigest,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
						trigger: "manual",
						isLatestCandidate: true,
					}),
				),
				...driveDirectSuccess({
					run: clearRun,
					digest: latestDigest,
					prevDigest: olderDigest,
					prevRev: RevisionRef.make("rev-pin-1"),
					rev: RevisionRef.make("rev-clear-2"),
					holdEvent: new StageAutoPromotionHoldCleared({
						originSlot: DEFAULT_ORIGIN_SLOT,
						deliveryRunId: clearRun.id,
						reason: NonEmptyReason.make("latest-candidate-manually-promoted"),
					}),
				}),
				Story.view(CdStageStatusView, stage, {
					_tag: "Idle",
					config,
					currentBuildDigest: latestDigest,
					currentVerified: true,
					lastVerifiedAtMs: clockMs,
					slots: [
						{
							slotId: DEFAULT_ORIGIN_SLOT,
							currentBuildDigest: latestDigest,
							autoPromotionHeld: false,
							heldBuildDigest: null,
							lastVerifiedAtMs: clockMs,
						},
					],
				} satisfies CdStageStatusState),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: autoRun.id,
						buildDigest: latestDigest,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
						trigger: "auto",
						isLatestCandidate: true,
					}),
				),
				...driveDirectSuccess({
					run: autoRun,
					digest: latestDigest,
					prevDigest: latestDigest,
					prevRev: RevisionRef.make("rev-clear-2"),
					rev: RevisionRef.make("rev-auto-3"),
					trigger: "auto",
				}),
				Story.view(CdStageStatusView, stage, {
					_tag: "Idle",
					config,
					currentBuildDigest: latestDigest,
					currentVerified: true,
					lastVerifiedAtMs: clockMs,
					slots: [
						{
							slotId: DEFAULT_ORIGIN_SLOT,
							currentBuildDigest: latestDigest,
							autoPromotionHeld: false,
							heldBuildDigest: null,
							lastVerifiedAtMs: clockMs,
						},
					],
				} satisfies CdStageStatusState),
			),
		);
	});

	it("tracks named multi-origin builds slots with independent holds and rejects unknown slots", () => {
		const clockMs = EpochMs.make(1_700_060_000_000);
		const stage = CdStage.ref(StageId.make("multi-origin-prod"));
		const campId = CampTargetId.make("camp-multi-origin");
		const appSlot = OriginSlotId.make("app");
		const cfgSlot = OriginSlotId.make("config");
		const unknownSlot = OriginSlotId.make("ghost");
		const appWh = WarehouseId.make("wh-app");
		const cfgWh = WarehouseId.make("wh-config");
		const flowTarget = DeliveryFlowTarget.make("argo-multi");
		const appOld = BuildDigest.make("sha256:slot-app-v1");
		const appNew = BuildDigest.make("sha256:slot-app-v2");
		const cfgNew = BuildDigest.make("sha256:slot-cfg-v1");
		const pinAppRun = CdDeliveryRun.ref(DeliveryRunId.make("run-slot-app-pin"));
		const cfgAutoRun = CdDeliveryRun.ref(
			DeliveryRunId.make("run-slot-cfg-auto"),
		);
		const targetRef = NonEmptyReason.make("gitops:prod@main");
		const summary = NonEmptyReason.make("synced");

		const config = {
			warehouseId: appWh,
			upstreamStages: UniqueStageList.make([]),
			availabilityStrategy: "direct" as const,
			quorumCount: null,
			requiredSoakMs: SoakMs.make(0),
			autoPromotion: "newest" as const,
			deliveryFlow: "gitops-pull" as const,
			flowTarget,
			campId,
			requiresApproval: false,
			implicitHealthVerification: true,
			triggerPullSync: false,
			originSlots: [
				{
					slotId: appSlot,
					warehouseId: appWh,
					upstreamStages: UniqueStageList.make([]),
					availabilityStrategy: "direct" as const,
					quorumCount: null,
					requiredSoakMs: SoakMs.make(0),
					autoPromotion: "newest" as const,
				},
				{
					slotId: cfgSlot,
					warehouseId: cfgWh,
					upstreamStages: UniqueStageList.make([]),
					availabilityStrategy: "direct" as const,
					quorumCount: null,
					requiredSoakMs: SoakMs.make(0),
					autoPromotion: "newest" as const,
				},
			],
		};

		return Effect.runPromise(
			story(
				Story.given(
					CdBuild.ref(appOld),
					new BuildRecorded({
						warehouseId: appWh,
						alias: BuildAlias.make("app-v1"),
						artifacts: [
							{
								kind: "oci-image",
								repository: "ghcr.io/hobo/app",
								reference: "1.0.0",
								digest: appOld,
							},
						],
						recordedAtMs: clockMs,
					}),
				),
				Story.given(
					CdBuild.ref(cfgNew),
					new BuildRecorded({
						warehouseId: cfgWh,
						alias: BuildAlias.make("cfg-v1"),
						artifacts: [
							{
								kind: "bindle-config",
								repository: "gitops/config",
								reference: "1.0.0",
								digest: cfgNew,
							},
						],
						recordedAtMs: clockMs,
					}),
				),
				Story.when(new ConfigureCdStage({ aggregateId: stage.id, config })),
				Story.then(stage, new CdStageConfigured({ config })),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: DeliveryRunId.make("run-slot-unknown"),
						buildDigest: appOld,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
						originSlot: unknownSlot,
					}),
				),
				Story.rejected(new UnknownOriginSlot({ originSlot: unknownSlot })),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: pinAppRun.id,
						buildDigest: appOld,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
						originSlot: appSlot,
						trigger: "manual",
						isLatestCandidate: false,
					}),
				),
				Story.then(
					stage,
					new StagePromotionStarted({
						deliveryRunId: pinAppRun.id,
						buildDigest: appOld,
						previousBuildDigest: null,
						previousRevision: null,
						campId,
						deliveryFlow: "gitops-pull",
						flowTarget,
						requiresApproval: false,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
						originSlot: appSlot,
						isLatestCandidate: false,
					}),
				),
				Story.then(
					pinAppRun,
					new DeliveryRunStarted({
						stageId: stage.id,
						campId,
						buildDigest: appOld,
						previousRevision: null,
						flowKind: "gitops-pull",
						flowTarget,
						requiresApproval: false,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.call(CdDeliveryFlow.publishRevision, {
					deliveryRunId: pinAppRun.id,
					stageId: stage.id,
					campId,
					buildDigest: appOld,
					flowKind: "gitops-pull",
					flowTarget,
					previousRevision: null,
				}),
				Story.succeed(CdDeliveryFlow.publishRevision, {
					outcome: {
						_tag: "Committed",
						revision: RevisionRef.make("rev-slot-app-1"),
						targetRef,
					},
				}),
				Story.then(
					pinAppRun,
					new DeliveryRevisionCommitted({
						revision: RevisionRef.make("rev-slot-app-1"),
						targetRef,
					}),
				),
				Story.call(CdDeliveryFlow.observeConvergence, {
					deliveryRunId: pinAppRun.id,
					stageId: stage.id,
					campId,
					flowKind: "gitops-pull",
					flowTarget,
					targetRevision: RevisionRef.make("rev-slot-app-1"),
					triggerSync: false,
				}),
				Story.succeed(CdDeliveryFlow.observeConvergence, {
					observation: {
						_tag: "Converged",
						appliedRevision: RevisionRef.make("rev-slot-app-1"),
						summary,
					},
				}),
				Story.then(
					pinAppRun,
					new DeliveryConvergenceObserved({
						appliedRevision: RevisionRef.make("rev-slot-app-1"),
						outOfSyncCount: NonNegativeCount.make(0),
						summary,
					}),
					new DeliveryRunVerified({
						passed: true,
						implicit: true,
						summary,
						verifiedAtMs: clockMs,
					}),
					new DeliveryRunCompleted({
						stageId: stage.id,
						buildDigest: appOld,
						appliedRevision: RevisionRef.make("rev-slot-app-1"),
						qualifiedAtMs: clockMs,
						summary,
					}),
				),
				Story.then(
					CdBuild.ref(appOld),
					new BuildQualifiedInStage({
						stageId: stage.id,
						deliveryRunId: pinAppRun.id,
						qualifiedAtMs: clockMs,
						summary,
					}),
				),
				Story.then(
					stage,
					new StageEnteredVerifying({
						deliveryRunId: pinAppRun.id,
						buildDigest: appOld,
					}),
					new StagePromotionCompleted({
						deliveryRunId: pinAppRun.id,
						buildDigest: appOld,
						appliedRevision: RevisionRef.make("rev-slot-app-1"),
						qualifiedAtMs: clockMs,
						summary,
						originSlot: appSlot,
					}),
					new StageAutoPromotionHoldSet({
						originSlot: appSlot,
						buildDigest: appOld,
						deliveryRunId: pinAppRun.id,
					}),
				),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: DeliveryRunId.make("run-slot-app-auto-blocked"),
						buildDigest: appNew,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
						originSlot: appSlot,
						trigger: "auto",
					}),
				),
				Story.rejected(
					new AutoPromotionHeld({
						originSlot: appSlot,
						heldBuildDigest: appOld,
						reason: NonEmptyReason.make("auto-promotion-held-by-manual-pin"),
					}),
				),
				Story.when(
					new RequestStagePromotion({
						aggregateId: stage.id,
						deliveryRunId: cfgAutoRun.id,
						buildDigest: cfgNew,
						nowMs: clockMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
						originSlot: cfgSlot,
						trigger: "auto",
					}),
				),
				Story.then(
					stage,
					new StagePromotionStarted({
						deliveryRunId: cfgAutoRun.id,
						buildDigest: cfgNew,
						previousBuildDigest: appOld,
						previousRevision: RevisionRef.make("rev-slot-app-1"),
						campId,
						deliveryFlow: "gitops-pull",
						flowTarget,
						requiresApproval: false,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
						originSlot: cfgSlot,
						trigger: "auto",
					}),
				),
				Story.then(
					cfgAutoRun,
					new DeliveryRunStarted({
						stageId: stage.id,
						campId,
						buildDigest: cfgNew,
						previousRevision: RevisionRef.make("rev-slot-app-1"),
						flowKind: "gitops-pull",
						flowTarget,
						requiresApproval: false,
						implicitHealthVerification: true,
						triggerPullSync: false,
						requestedAtMs: clockMs,
					}),
				),
				Story.call(CdDeliveryFlow.publishRevision, {
					deliveryRunId: cfgAutoRun.id,
					stageId: stage.id,
					campId,
					buildDigest: cfgNew,
					flowKind: "gitops-pull",
					flowTarget,
					previousRevision: RevisionRef.make("rev-slot-app-1"),
				}),
				Story.succeed(CdDeliveryFlow.publishRevision, {
					outcome: {
						_tag: "Committed",
						revision: RevisionRef.make("rev-slot-cfg-1"),
						targetRef,
					},
				}),
				Story.then(
					cfgAutoRun,
					new DeliveryRevisionCommitted({
						revision: RevisionRef.make("rev-slot-cfg-1"),
						targetRef,
					}),
				),
				Story.call(CdDeliveryFlow.observeConvergence, {
					deliveryRunId: cfgAutoRun.id,
					stageId: stage.id,
					campId,
					flowKind: "gitops-pull",
					flowTarget,
					targetRevision: RevisionRef.make("rev-slot-cfg-1"),
					triggerSync: false,
				}),
				Story.succeed(CdDeliveryFlow.observeConvergence, {
					observation: {
						_tag: "Converged",
						appliedRevision: RevisionRef.make("rev-slot-cfg-1"),
						summary,
					},
				}),
				Story.then(
					cfgAutoRun,
					new DeliveryConvergenceObserved({
						appliedRevision: RevisionRef.make("rev-slot-cfg-1"),
						outOfSyncCount: NonNegativeCount.make(0),
						summary,
					}),
					new DeliveryRunVerified({
						passed: true,
						implicit: true,
						summary,
						verifiedAtMs: clockMs,
					}),
					new DeliveryRunCompleted({
						stageId: stage.id,
						buildDigest: cfgNew,
						appliedRevision: RevisionRef.make("rev-slot-cfg-1"),
						qualifiedAtMs: clockMs,
						summary,
					}),
				),
				Story.then(
					CdBuild.ref(cfgNew),
					new BuildQualifiedInStage({
						stageId: stage.id,
						deliveryRunId: cfgAutoRun.id,
						qualifiedAtMs: clockMs,
						summary,
					}),
				),
				Story.then(
					stage,
					new StageEnteredVerifying({
						deliveryRunId: cfgAutoRun.id,
						buildDigest: cfgNew,
					}),
					new StagePromotionCompleted({
						deliveryRunId: cfgAutoRun.id,
						buildDigest: cfgNew,
						appliedRevision: RevisionRef.make("rev-slot-cfg-1"),
						qualifiedAtMs: clockMs,
						summary,
						originSlot: cfgSlot,
					}),
				),
				Story.view(CdStageStatusView, stage, {
					_tag: "Idle",
					config,
					currentBuildDigest: cfgNew,
					currentVerified: true,
					lastVerifiedAtMs: clockMs,
					slots: [
						{
							slotId: appSlot,
							currentBuildDigest: appOld,
							autoPromotionHeld: true,
							heldBuildDigest: appOld,
							lastVerifiedAtMs: clockMs,
						},
						{
							slotId: cfgSlot,
							currentBuildDigest: cfgNew,
							autoPromotionHeld: false,
							heldBuildDigest: null,
							lastVerifiedAtMs: clockMs,
						},
					],
				} satisfies CdStageStatusState),
			),
		);
	});
});
