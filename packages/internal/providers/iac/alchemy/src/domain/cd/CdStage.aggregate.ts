import * as Domain from "@alchemy.run/domain";
import { compareInstants, instant } from "@hobo/core/order";
import * as Schema from "effect/Schema";
import {
	AutoPromotionPolicy,
	AvailabilityStrategy,
	BuildDigest,
	CampTargetId,
	DEFAULT_ORIGIN_SLOT,
	DeliveryFlowKind,
	DeliveryFlowTarget,
	DeliveryRunId,
	EpochMs,
	NonEmptyReason,
	OriginSlotId,
	PositiveCount,
	PromotionTrigger,
	RevisionRef,
	SoakMs,
	StageId,
	StagePhase,
	UniqueStageList,
	WarehouseId,
} from "./ids.js";

export const UpstreamQualificationEvidence = Schema.Struct({
	stageId: StageId,
	qualifiedAtMs: EpochMs,
});
export type UpstreamQualificationEvidence =
	typeof UpstreamQualificationEvidence.Type;

export const OriginSlotConfig = Schema.Struct({
	slotId: OriginSlotId,
	warehouseId: Schema.NullOr(WarehouseId),
	upstreamStages: UniqueStageList,
	availabilityStrategy: AvailabilityStrategy,
	quorumCount: Schema.NullOr(PositiveCount),
	requiredSoakMs: SoakMs,
	autoPromotion: AutoPromotionPolicy,
});
export type OriginSlotConfig = typeof OriginSlotConfig.Type;

export const OriginSlotStatus = Schema.Struct({
	slotId: OriginSlotId,
	currentBuildDigest: Schema.NullOr(BuildDigest),
	autoPromotionHeld: Schema.Boolean,
	heldBuildDigest: Schema.NullOr(BuildDigest),
	lastVerifiedAtMs: Schema.NullOr(EpochMs),
});
export type OriginSlotStatus = typeof OriginSlotStatus.Type;

export const CdStageConfig = Schema.Struct({
	warehouseId: Schema.NullOr(WarehouseId),
	upstreamStages: UniqueStageList,
	availabilityStrategy: AvailabilityStrategy,
	quorumCount: Schema.NullOr(PositiveCount),
	requiredSoakMs: SoakMs,
	autoPromotion: AutoPromotionPolicy,
	deliveryFlow: DeliveryFlowKind,
	flowTarget: DeliveryFlowTarget,
	campId: CampTargetId,
	requiresApproval: Schema.Boolean,
	implicitHealthVerification: Schema.Boolean,
	triggerPullSync: Schema.Boolean,
	originSlots: Schema.optional(Schema.Array(OriginSlotConfig)),
});
export type CdStageConfig = typeof CdStageConfig.Type;

export const QueuedStagePromotion = Schema.Struct({
	deliveryRunId: DeliveryRunId,
	buildDigest: BuildDigest,
	requestedAtMs: EpochMs,
	originSlot: Schema.optional(OriginSlotId),
	trigger: Schema.optional(PromotionTrigger),
	isLatestCandidate: Schema.optional(Schema.Boolean),
});
export type QueuedStagePromotion = typeof QueuedStagePromotion.Type;

export class StageNotConfigured extends Domain.Rejection(
	"StageNotConfigured",
	{},
) {}

export class InvalidStageConfiguration extends Domain.Rejection(
	"InvalidStageConfiguration",
	{
		reason: NonEmptyReason,
	},
) {}

export class UnknownOriginSlot extends Domain.Rejection("UnknownOriginSlot", {
	originSlot: OriginSlotId,
}) {}

export class AutoPromotionHeld extends Domain.Rejection("AutoPromotionHeld", {
	originSlot: OriginSlotId,
	heldBuildDigest: Schema.NullOr(BuildDigest),
	reason: NonEmptyReason,
}) {}

export class BuildNotEligibleForStage extends Domain.Rejection(
	"BuildNotEligibleForStage",
	{
		buildDigest: BuildDigest,
		reason: NonEmptyReason,
	},
) {}

export class SoakTimeNotElapsed extends Domain.Rejection("SoakTimeNotElapsed", {
	buildDigest: BuildDigest,
	earliestEligibleAtMs: EpochMs,
	nowMs: EpochMs,
}) {}

export class StageRunMismatch extends Domain.Rejection("StageRunMismatch", {
	expectedRunId: Schema.NullOr(DeliveryRunId),
	actualRunId: DeliveryRunId,
	phase: StagePhase,
}) {}

export class StageBusy extends Domain.Rejection("StageBusy", {
	phase: StagePhase,
	activeRunId: DeliveryRunId,
}) {}

export class NoCurrentBuildToReverify extends Domain.Rejection(
	"NoCurrentBuildToReverify",
	{},
) {}

export class StageNotVerifying extends Domain.Rejection("StageNotVerifying", {
	phase: StagePhase,
}) {}

export class CdStageConfigured extends Domain.Event("CdStageConfigured", {
	config: CdStageConfig,
}) {}

export class StagePromotionStarted extends Domain.Event(
	"StagePromotionStarted",
	{
		deliveryRunId: DeliveryRunId,
		buildDigest: BuildDigest,
		previousBuildDigest: Schema.NullOr(BuildDigest),
		previousRevision: Schema.NullOr(RevisionRef),
		campId: CampTargetId,
		deliveryFlow: DeliveryFlowKind,
		flowTarget: DeliveryFlowTarget,
		requiresApproval: Schema.Boolean,
		implicitHealthVerification: Schema.Boolean,
		triggerPullSync: Schema.Boolean,
		requestedAtMs: EpochMs,
		originSlot: Schema.optional(OriginSlotId),
		trigger: Schema.optional(PromotionTrigger),
		isLatestCandidate: Schema.optional(Schema.Boolean),
	},
) {}

export class StagePromotionQueued extends Domain.Event("StagePromotionQueued", {
	deliveryRunId: DeliveryRunId,
	buildDigest: BuildDigest,
	requestedAtMs: EpochMs,
	originSlot: Schema.optional(OriginSlotId),
	trigger: Schema.optional(PromotionTrigger),
	isLatestCandidate: Schema.optional(Schema.Boolean),
}) {}

export class StagePromotionSuperseded extends Domain.Event(
	"StagePromotionSuperseded",
	{
		supersededRunId: DeliveryRunId,
		supersededBuildDigest: BuildDigest,
		replacementRunId: DeliveryRunId,
		replacementBuildDigest: BuildDigest,
	},
) {}

export class StageEnteredVerifying extends Domain.Event(
	"StageEnteredVerifying",
	{
		deliveryRunId: DeliveryRunId,
		buildDigest: BuildDigest,
	},
) {}

export class StagePromotionCompleted extends Domain.Event(
	"StagePromotionCompleted",
	{
		deliveryRunId: DeliveryRunId,
		buildDigest: BuildDigest,
		appliedRevision: Schema.NullOr(RevisionRef),
		qualifiedAtMs: EpochMs,
		summary: NonEmptyReason,
		originSlot: Schema.optional(OriginSlotId),
	},
) {}

export class StageAutoPromotionHoldSet extends Domain.Event(
	"StageAutoPromotionHoldSet",
	{
		originSlot: OriginSlotId,
		buildDigest: BuildDigest,
		deliveryRunId: DeliveryRunId,
	},
) {}

export class StageAutoPromotionHoldCleared extends Domain.Event(
	"StageAutoPromotionHoldCleared",
	{
		originSlot: OriginSlotId,
		deliveryRunId: Schema.NullOr(DeliveryRunId),
		reason: NonEmptyReason,
	},
) {}

export class StagePromotionFailed extends Domain.Event("StagePromotionFailed", {
	deliveryRunId: DeliveryRunId,
	buildDigest: BuildDigest,
	reason: NonEmptyReason,
}) {}

export class StageReverificationStarted extends Domain.Event(
	"StageReverificationStarted",
	{
		deliveryRunId: DeliveryRunId,
		buildDigest: BuildDigest,
		campId: CampTargetId,
		flowTarget: DeliveryFlowTarget,
		startedAtMs: EpochMs,
	},
) {}

export class StageVerificationAborted extends Domain.Event(
	"StageVerificationAborted",
	{
		deliveryRunId: DeliveryRunId,
		buildDigest: BuildDigest,
		reason: NonEmptyReason,
	},
) {}

export class ConfigureCdStage extends Domain.Command(
	"ConfigureCdStage",
	{
		input: { aggregateId: StageId, config: CdStageConfig },
		events: [CdStageConfigured, StageAutoPromotionHoldCleared],
		rejects: [InvalidStageConfiguration],
	},
	{
		description:
			"Configure a CD Stage node with lineage strategy, multi-origin slots, soak duration, auto-promotion policy, and pluggable delivery flow.",
	},
) {}

export class RequestStagePromotion extends Domain.Command(
	"RequestStagePromotion",
	{
		input: {
			aggregateId: StageId,
			deliveryRunId: DeliveryRunId,
			buildDigest: BuildDigest,
			nowMs: EpochMs,
			upstreamQualifications: Schema.Array(UpstreamQualificationEvidence),
			manualApprovalExpiresAtMs: Schema.NullOr(EpochMs),
			originSlot: Schema.optional(OriginSlotId),
			trigger: Schema.optional(PromotionTrigger),
			isLatestCandidate: Schema.optional(Schema.Boolean),
		},
		events: [
			StagePromotionStarted,
			StagePromotionQueued,
			StagePromotionSuperseded,
		],
		rejects: [
			StageNotConfigured,
			UnknownOriginSlot,
			AutoPromotionHeld,
			BuildNotEligibleForStage,
			SoakTimeNotElapsed,
		],
	},
	{
		description:
			"Admit eligible builds to a Stage origin slot under lineage, soak, auto-promotion hold, or manual approval, queueing or superseding when active.",
	},
) {}

export class MarkStageVerifying extends Domain.Command(
	"MarkStageVerifying",
	{
		input: { aggregateId: StageId, deliveryRunId: DeliveryRunId },
		events: [StageEnteredVerifying],
		rejects: [StageNotConfigured, StageRunMismatch],
	},
	{
		description:
			"Transition an active Stage promotion into verification so concurrent promotions wait until verification settles.",
	},
) {}

export class CompleteStagePromotion extends Domain.Command(
	"CompleteStagePromotion",
	{
		input: {
			aggregateId: StageId,
			deliveryRunId: DeliveryRunId,
			appliedRevision: Schema.NullOr(RevisionRef),
			qualifiedAtMs: EpochMs,
			summary: NonEmptyReason,
		},
		events: [
			StagePromotionCompleted,
			StageAutoPromotionHoldSet,
			StageAutoPromotionHoldCleared,
			StagePromotionStarted,
		],
		rejects: [StageNotConfigured, StageRunMismatch],
	},
	{
		description:
			"Mark the active Stage promotion complete, update Kargo auto-promotion holds for the origin slot, and start queued builds if pending.",
	},
) {}

export class FailStagePromotion extends Domain.Command(
	"FailStagePromotion",
	{
		input: {
			aggregateId: StageId,
			deliveryRunId: DeliveryRunId,
			reason: NonEmptyReason,
		},
		events: [StagePromotionFailed, StagePromotionStarted],
		rejects: [StageNotConfigured, StageRunMismatch],
	},
	{
		description:
			"Record failure of the active Stage promotion without altering auto-promotion holds and advance queued builds if pending.",
	},
) {}

export class ReverifyStageBuild extends Domain.Command(
	"ReverifyStageBuild",
	{
		input: {
			aggregateId: StageId,
			deliveryRunId: DeliveryRunId,
			nowMs: EpochMs,
		},
		events: [StageReverificationStarted],
		rejects: [StageNotConfigured, StageBusy, NoCurrentBuildToReverify],
	},
	{
		description:
			"Re-run verification against the Stage current build without re-deploying.",
	},
) {}

export class AbortStageVerification extends Domain.Command(
	"AbortStageVerification",
	{
		input: { aggregateId: StageId, reason: NonEmptyReason },
		events: [StageVerificationAborted, StagePromotionStarted],
		rejects: [StageNotConfigured, StageNotVerifying],
	},
	{
		description:
			"Abort an ongoing Stage verification and advance queued builds if pending.",
	},
) {}

const idleStageFields = {
	config: CdStageConfig,
	currentBuildDigest: Schema.NullOr(BuildDigest),
	currentRevision: Schema.NullOr(RevisionRef),
	currentVerified: Schema.Boolean,
	lastVerifiedAtMs: Schema.NullOr(EpochMs),
	slots: Schema.Array(OriginSlotStatus),
};
const activeStageFields = {
	config: CdStageConfig,
	activeRunId: DeliveryRunId,
	activeBuildDigest: BuildDigest,
	activeOriginSlot: OriginSlotId,
	activeTrigger: PromotionTrigger,
	activeIsLatestCandidate: Schema.Boolean,
	currentBuildDigest: Schema.NullOr(BuildDigest),
	currentRevision: Schema.NullOr(RevisionRef),
	currentVerified: Schema.Boolean,
	lastVerifiedAtMs: Schema.NullOr(EpochMs),
	slots: idleStageFields.slots,
	pending: Schema.NullOr(QueuedStagePromotion),
};

export const CdStageState = Schema.Union([
	Schema.TaggedStruct("Unconfigured", {}),
	Schema.TaggedStruct("Idle", idleStageFields),
	Schema.TaggedStruct("Promoting", activeStageFields),
	Schema.TaggedStruct("Verifying", activeStageFields),
]).pipe(Schema.toTaggedUnion("_tag"));
export type CdStageState = typeof CdStageState.Type;
const hasActiveRun = CdStageState.isAnyOf(["Promoting", "Verifying"]);

function stagePhaseOf(state: CdStageState): StagePhase {
	switch (state._tag) {
		case "Unconfigured":
			return "unconfigured";
		case "Idle":
			return "idle";
		case "Promoting":
			return "promoting";
		case "Verifying":
			return "verifying";
	}
}

function defaultSlotConfigFrom(config: CdStageConfig): OriginSlotConfig {
	return {
		slotId: DEFAULT_ORIGIN_SLOT,
		warehouseId: config.warehouseId,
		upstreamStages: config.upstreamStages,
		availabilityStrategy: config.availabilityStrategy,
		quorumCount: config.quorumCount,
		requiredSoakMs: config.requiredSoakMs,
		autoPromotion: config.autoPromotion,
	};
}

export function effectiveOriginSlots(
	config: CdStageConfig,
): readonly OriginSlotConfig[] {
	if (config.originSlots !== undefined && config.originSlots.length > 0) {
		return config.originSlots;
	}
	return [defaultSlotConfigFrom(config)];
}

function resolveSlotConfig(
	config: CdStageConfig,
	originSlot: OriginSlotId,
): OriginSlotConfig | null {
	for (const slot of effectiveOriginSlots(config)) {
		if (slot.slotId === originSlot) return slot;
	}
	return null;
}

function findSlotStatus(
	slots: readonly OriginSlotStatus[],
	originSlot: OriginSlotId,
): OriginSlotStatus | undefined {
	return slots.find((slot) => slot.slotId === originSlot);
}

function permitsAutoPromotion(
	config: CdStageConfig,
	originSlot: OriginSlotId,
): boolean {
	const slot = resolveSlotConfig(config, originSlot);
	return slot !== null && slot.autoPromotion !== "manual";
}
function holdsAutoPromotion(
	slots: readonly OriginSlotStatus[],
	originSlot: OriginSlotId,
): boolean {
	return findSlotStatus(slots, originSlot)?.autoPromotionHeld === true;
}

function syncSlotsForConfig(
	config: CdStageConfig,
	existing: readonly OriginSlotStatus[],
): OriginSlotStatus[] {
	const byId = new Map<OriginSlotId, OriginSlotStatus>();
	for (const slot of existing) {
		byId.set(slot.slotId, slot);
	}
	return effectiveOriginSlots(config).map((slotConfig) =>
		syncSlotForConfig(slotConfig, byId.get(slotConfig.slotId)),
	);
}
function syncSlotForConfig(
	slotConfig: OriginSlotConfig,
	prev: OriginSlotStatus | undefined,
): OriginSlotStatus {
	if (prev === undefined) {
		return {
			slotId: slotConfig.slotId,
			currentBuildDigest: null,
			autoPromotionHeld: false,
			heldBuildDigest: null,
			lastVerifiedAtMs: null,
		};
	}
	if (slotConfig.autoPromotion === "manual" && prev.autoPromotionHeld) {
		return {
			...prev,
			autoPromotionHeld: false,
			heldBuildDigest: null,
		};
	}
	return prev;
}

type SlotUpdate =
	| {
			readonly autoPromotionHeld: true;
			readonly heldBuildDigest: BuildDigest;
	  }
	| { readonly autoPromotionHeld: false; readonly heldBuildDigest: null }
	| {
			readonly currentBuildDigest: BuildDigest;
			readonly lastVerifiedAtMs: EpochMs;
	  };
function updateSlotStatus(
	slots: readonly OriginSlotStatus[],
	originSlot: OriginSlotId,
	update: SlotUpdate,
): OriginSlotStatus[] {
	let matched = false;
	const next = slots.map((slot) => {
		if (slot.slotId !== originSlot) return slot;
		matched = true;
		return "currentBuildDigest" in update
			? {
					...slot,
					currentBuildDigest: update.currentBuildDigest,
					lastVerifiedAtMs: update.lastVerifiedAtMs,
				}
			: {
					...slot,
					autoPromotionHeld: update.autoPromotionHeld,
					heldBuildDigest: update.heldBuildDigest,
				};
	});
	if (matched) return next;
	return [
		...next,
		{
			slotId: originSlot,
			currentBuildDigest: null,
			autoPromotionHeld: false,
			heldBuildDigest: null,
			lastVerifiedAtMs: null,
			...update,
		},
	];
}

function validateSlotStrategy(slot: {
	readonly warehouseId: WarehouseId | null;
	readonly upstreamStages: readonly StageId[];
	readonly availabilityStrategy: AvailabilityStrategy;
	readonly quorumCount: PositiveCount | null;
}): NonEmptyReason | null {
	if (slot.availabilityStrategy === "direct") {
		if (slot.warehouseId === null) {
			return NonEmptyReason.make("direct-stage-requires-warehouse-id");
		}
		if (slot.quorumCount !== null) {
			return NonEmptyReason.make("direct-stage-forbids-quorum-count");
		}
		return null;
	}
	if (slot.upstreamStages.length === 0) {
		return NonEmptyReason.make(
			"upstream-availability-requires-upstream-stages",
		);
	}
	if (slot.availabilityStrategy === "quorum") {
		if (slot.quorumCount === null) {
			return NonEmptyReason.make("quorum-strategy-requires-quorum-count");
		}
		if (slot.quorumCount > slot.upstreamStages.length) {
			return NonEmptyReason.make("quorum-count-exceeds-upstream-stage-count");
		}
		return null;
	}
	if (slot.quorumCount !== null) {
		return NonEmptyReason.make("quorum-count-only-valid-for-quorum-strategy");
	}
	return null;
}

function validateStageConfig(config: CdStageConfig): NonEmptyReason | null {
	const baseReason = validateSlotStrategy(config);
	if (baseReason !== null) return baseReason;
	if (config.originSlots === undefined || config.originSlots.length === 0) {
		return null;
	}
	const seen = new Set<OriginSlotId>();
	for (const slot of config.originSlots) {
		if (seen.has(slot.slotId)) {
			return NonEmptyReason.make(`duplicate-origin-slot:${slot.slotId}`);
		}
		seen.add(slot.slotId);
		const slotReason = validateSlotStrategy(slot);
		if (slotReason !== null) return slotReason;
	}
	return null;
}

type EligibilityCheck =
	| { readonly _tag: "Eligible" }
	| { readonly _tag: "SoakPending"; readonly earliestEligibleAtMs: EpochMs }
	| { readonly _tag: "Ineligible"; readonly reason: NonEmptyReason };

function evaluateEligibility(
	slot: OriginSlotConfig,
	nowMs: EpochMs,
	upstreamQualifications: readonly UpstreamQualificationEvidence[],
	manualApprovalExpiresAtMs: EpochMs | null,
): EligibilityCheck {
	if (manualApprovalExpiresAtMs !== null && manualApprovalExpiresAtMs > nowMs) {
		return { _tag: "Eligible" };
	}
	if (slot.availabilityStrategy === "direct") {
		return { _tag: "Eligible" };
	}

	const earliestByUpstream = new Map<StageId, number>();
	const allowed = new Set<StageId>(slot.upstreamStages);
	for (const entry of upstreamQualifications) {
		if (!allowed.has(entry.stageId)) continue;
		const readyAt = entry.qualifiedAtMs + slot.requiredSoakMs;
		const existing = earliestByUpstream.get(entry.stageId);
		if (
			existing === undefined ||
			compareInstants(instant(readyAt), instant(existing)) < 0
		) {
			earliestByUpstream.set(entry.stageId, readyAt);
		}
	}

	const requiredCount =
		slot.availabilityStrategy === "one-of"
			? 1
			: slot.availabilityStrategy === "all"
				? slot.upstreamStages.length
				: (slot.quorumCount ?? slot.upstreamStages.length);

	if (earliestByUpstream.size < requiredCount) {
		return {
			_tag: "Ineligible",
			reason: NonEmptyReason.make(
				`upstream-qualification-insufficient:${earliestByUpstream.size}/${requiredCount}`,
			),
		};
	}

	const sortedReadyTimes = [...earliestByUpstream.values()].sort(
		(a, b) => a - b,
	);
	const thresholdReadyAt = sortedReadyTimes[requiredCount - 1];
	if (thresholdReadyAt === undefined) {
		return {
			_tag: "Ineligible",
			reason: NonEmptyReason.make("upstream-qualification-missing"),
		};
	}
	if (thresholdReadyAt > nowMs) {
		return {
			_tag: "SoakPending",
			earliestEligibleAtMs: EpochMs.make(thresholdReadyAt),
		};
	}
	return { _tag: "Eligible" };
}

interface StagePromotionStartedFields {
	deliveryRunId: DeliveryRunId;
	buildDigest: BuildDigest;
	previousBuildDigest: BuildDigest | null;
	previousRevision: RevisionRef | null;
	campId: CampTargetId;
	deliveryFlow: DeliveryFlowKind;
	flowTarget: DeliveryFlowTarget;
	requiresApproval: boolean;
	implicitHealthVerification: boolean;
	triggerPullSync: boolean;
	requestedAtMs: EpochMs;
	originSlot?: OriginSlotId;
	trigger?: PromotionTrigger;
	isLatestCandidate?: boolean;
}

interface StagePromotionQueuedFields {
	deliveryRunId: DeliveryRunId;
	buildDigest: BuildDigest;
	requestedAtMs: EpochMs;
	originSlot?: OriginSlotId;
	trigger?: PromotionTrigger;
	isLatestCandidate?: boolean;
}

interface StagePromotionCompletedFields {
	deliveryRunId: DeliveryRunId;
	buildDigest: BuildDigest;
	appliedRevision: RevisionRef | null;
	qualifiedAtMs: EpochMs;
	summary: NonEmptyReason;
	originSlot?: OriginSlotId;
}

function buildPromotionStartEvent(
	config: CdStageConfig,
	deliveryRunId: DeliveryRunId,
	buildDigest: BuildDigest,
	previousBuildDigest: BuildDigest | null,
	previousRevision: RevisionRef | null,
	requestedAtMs: EpochMs,
	originSlot: OriginSlotId,
	trigger: PromotionTrigger,
	isLatestCandidate: boolean,
): StagePromotionStarted {
	const fields: StagePromotionStartedFields = {
		deliveryRunId,
		buildDigest,
		previousBuildDigest,
		previousRevision,
		campId: config.campId,
		deliveryFlow: config.deliveryFlow,
		flowTarget: config.flowTarget,
		requiresApproval: config.requiresApproval,
		implicitHealthVerification: config.implicitHealthVerification,
		triggerPullSync: config.triggerPullSync,
		requestedAtMs,
	};
	if (originSlot !== DEFAULT_ORIGIN_SLOT) fields.originSlot = originSlot;
	if (trigger !== "manual") fields.trigger = trigger;
	if (!isLatestCandidate) fields.isLatestCandidate = isLatestCandidate;
	return new StagePromotionStarted(fields);
}

export class CdStage extends Domain.Aggregate("CdStage", {
	id: StageId,
	state: CdStageState,
	initial: { _tag: "Unconfigured" },
	keyOf: (command) => command.aggregateId,
	commands: [
		ConfigureCdStage,
		RequestStagePromotion,
		MarkStageVerifying,
		CompleteStagePromotion,
		FailStagePromotion,
		ReverifyStageBuild,
		AbortStageVerification,
	],

	invariants: {
		verifiedBuild: (state) =>
			state._tag === "Unconfigured" ||
			!state.currentVerified ||
			(state.currentBuildDigest !== null && state.lastVerifiedAtMs !== null),
	},
	transitions: {
		verifyActiveRun: ({ before, after, command }) =>
			command._tag !== "MarkStageVerifying" ||
			(before._tag === "Promoting" &&
				after._tag === "Verifying" &&
				before.activeRunId === command.deliveryRunId &&
				after.activeRunId === command.deliveryRunId &&
				after.activeBuildDigest === before.activeBuildDigest),
		completeActiveRun: ({ before, after, command }) =>
			command._tag !== "CompleteStagePromotion" ||
			(hasActiveRun(before) &&
				before.activeRunId === command.deliveryRunId &&
				after._tag !== "Unconfigured" &&
				after.currentBuildDigest === before.activeBuildDigest &&
				after.currentVerified &&
				after.lastVerifiedAtMs === command.qualifiedAtMs),
	},
	decide: {
		ConfigureCdStage: (state, cmd) => {
			const errorReason = validateStageConfig(cmd.config);
			if (errorReason !== null) {
				return new InvalidStageConfiguration({ reason: errorReason });
			}
			const events: Array<CdStageConfigured | StageAutoPromotionHoldCleared> = [
				new CdStageConfigured({ config: cmd.config }),
			];
			if (state._tag !== "Unconfigured") {
				const nextConfigs = new Map<OriginSlotId, OriginSlotConfig>();
				for (const slotConfig of effectiveOriginSlots(cmd.config)) {
					nextConfigs.set(slotConfig.slotId, slotConfig);
				}
				for (const prevSlot of state.slots) {
					if (!prevSlot.autoPromotionHeld) continue;
					const nextConfig = nextConfigs.get(prevSlot.slotId);
					if (
						nextConfig === undefined ||
						nextConfig.autoPromotion === "manual"
					) {
						events.push(
							new StageAutoPromotionHoldCleared({
								originSlot: prevSlot.slotId,
								deliveryRunId: null,
								reason: NonEmptyReason.make("auto-promotion-disabled"),
							}),
						);
					}
				}
			}
			return events;
		},
		RequestStagePromotion: (state, cmd) => {
			if (state._tag === "Unconfigured") {
				return new StageNotConfigured({});
			}
			const originSlot = cmd.originSlot ?? DEFAULT_ORIGIN_SLOT;
			const trigger: PromotionTrigger = cmd.trigger ?? "manual";
			const isLatestCandidate = cmd.isLatestCandidate ?? true;
			const slotConfig = resolveSlotConfig(state.config, originSlot);
			if (slotConfig === null) {
				return new UnknownOriginSlot({ originSlot });
			}
			if (trigger === "auto") {
				if (slotConfig.autoPromotion === "manual") {
					return new AutoPromotionHeld({
						originSlot,
						heldBuildDigest: null,
						reason: NonEmptyReason.make("auto-promotion-disabled-for-slot"),
					});
				}
				const slotStatus = findSlotStatus(state.slots, originSlot);
				if (slotStatus?.autoPromotionHeld) {
					return new AutoPromotionHeld({
						originSlot,
						heldBuildDigest: slotStatus.heldBuildDigest,
						reason: NonEmptyReason.make("auto-promotion-held-by-manual-pin"),
					});
				}
			}
			const check = evaluateEligibility(
				slotConfig,
				cmd.nowMs,
				cmd.upstreamQualifications,
				cmd.manualApprovalExpiresAtMs,
			);
			if (check._tag === "SoakPending") {
				return new SoakTimeNotElapsed({
					buildDigest: cmd.buildDigest,
					earliestEligibleAtMs: check.earliestEligibleAtMs,
					nowMs: cmd.nowMs,
				});
			}
			if (check._tag === "Ineligible") {
				return new BuildNotEligibleForStage({
					buildDigest: cmd.buildDigest,
					reason: check.reason,
				});
			}
			if (state._tag === "Idle") {
				const slotCurrent =
					findSlotStatus(state.slots, originSlot)?.currentBuildDigest ??
					state.currentBuildDigest;
				return [
					buildPromotionStartEvent(
						state.config,
						cmd.deliveryRunId,
						cmd.buildDigest,
						slotCurrent,
						state.currentRevision,
						cmd.nowMs,
						originSlot,
						trigger,
						isLatestCandidate,
					),
				];
			}
			const queuedFields: StagePromotionQueuedFields = {
				deliveryRunId: cmd.deliveryRunId,
				buildDigest: cmd.buildDigest,
				requestedAtMs: cmd.nowMs,
			};
			if (originSlot !== DEFAULT_ORIGIN_SLOT) {
				queuedFields.originSlot = originSlot;
			}
			if (trigger !== "manual") queuedFields.trigger = trigger;
			if (!isLatestCandidate) {
				queuedFields.isLatestCandidate = isLatestCandidate;
			}
			const queued = new StagePromotionQueued(queuedFields);
			if (state.pending !== null) {
				return [
					new StagePromotionSuperseded({
						supersededRunId: state.pending.deliveryRunId,
						supersededBuildDigest: state.pending.buildDigest,
						replacementRunId: cmd.deliveryRunId,
						replacementBuildDigest: cmd.buildDigest,
					}),
					queued,
				];
			}
			return [queued];
		},
		MarkStageVerifying: (state, cmd) => {
			if (state._tag === "Unconfigured") {
				return new StageNotConfigured({});
			}
			if (
				state._tag !== "Promoting" ||
				state.activeRunId !== cmd.deliveryRunId
			) {
				return new StageRunMismatch({
					expectedRunId: hasActiveRun(state) ? state.activeRunId : null,
					actualRunId: cmd.deliveryRunId,
					phase: stagePhaseOf(state),
				});
			}
			return [
				new StageEnteredVerifying({
					deliveryRunId: state.activeRunId,
					buildDigest: state.activeBuildDigest,
				}),
			];
		},
		CompleteStagePromotion: (state, cmd) => {
			if (state._tag === "Unconfigured") {
				return new StageNotConfigured({});
			}
			if (!hasActiveRun(state) || state.activeRunId !== cmd.deliveryRunId) {
				return new StageRunMismatch({
					expectedRunId: hasActiveRun(state) ? state.activeRunId : null,
					actualRunId: cmd.deliveryRunId,
					phase: stagePhaseOf(state),
				});
			}
			const completedFields: StagePromotionCompletedFields = {
				deliveryRunId: state.activeRunId,
				buildDigest: state.activeBuildDigest,
				appliedRevision: cmd.appliedRevision,
				qualifiedAtMs: cmd.qualifiedAtMs,
				summary: cmd.summary,
			};
			if (state.activeOriginSlot !== DEFAULT_ORIGIN_SLOT) {
				completedFields.originSlot = state.activeOriginSlot;
			}
			const events: Array<
				| StagePromotionCompleted
				| StageAutoPromotionHoldSet
				| StageAutoPromotionHoldCleared
				| StagePromotionStarted
			> = [new StagePromotionCompleted(completedFields)];
			if (
				state.activeTrigger === "manual" &&
				!state.activeIsLatestCandidate &&
				permitsAutoPromotion(state.config, state.activeOriginSlot)
			) {
				events.push(
					new StageAutoPromotionHoldSet({
						originSlot: state.activeOriginSlot,
						buildDigest: state.activeBuildDigest,
						deliveryRunId: state.activeRunId,
					}),
				);
			} else if (
				state.activeTrigger === "manual" &&
				state.activeIsLatestCandidate &&
				holdsAutoPromotion(state.slots, state.activeOriginSlot)
			) {
				events.push(
					new StageAutoPromotionHoldCleared({
						originSlot: state.activeOriginSlot,
						deliveryRunId: state.activeRunId,
						reason: NonEmptyReason.make("latest-candidate-manually-promoted"),
					}),
				);
			}
			const nextRevision = cmd.appliedRevision ?? state.currentRevision;
			if (state.pending !== null) {
				events.push(
					buildPromotionStartEvent(
						state.config,
						state.pending.deliveryRunId,
						state.pending.buildDigest,
						state.activeBuildDigest,
						nextRevision,
						state.pending.requestedAtMs,
						state.pending.originSlot ?? DEFAULT_ORIGIN_SLOT,
						state.pending.trigger ?? "manual",
						state.pending.isLatestCandidate ?? true,
					),
				);
			}
			return events;
		},
		FailStagePromotion: (state, cmd) => {
			if (state._tag === "Unconfigured") {
				return new StageNotConfigured({});
			}
			if (!hasActiveRun(state) || state.activeRunId !== cmd.deliveryRunId) {
				return new StageRunMismatch({
					expectedRunId: hasActiveRun(state) ? state.activeRunId : null,
					actualRunId: cmd.deliveryRunId,
					phase: stagePhaseOf(state),
				});
			}
			const failed = new StagePromotionFailed({
				deliveryRunId: state.activeRunId,
				buildDigest: state.activeBuildDigest,
				reason: cmd.reason,
			});
			if (state.pending !== null) {
				return [
					failed,
					buildPromotionStartEvent(
						state.config,
						state.pending.deliveryRunId,
						state.pending.buildDigest,
						state.currentBuildDigest,
						state.currentRevision,
						state.pending.requestedAtMs,
						state.pending.originSlot ?? DEFAULT_ORIGIN_SLOT,
						state.pending.trigger ?? "manual",
						state.pending.isLatestCandidate ?? true,
					),
				];
			}
			return [failed];
		},
		ReverifyStageBuild: (state, cmd) => {
			if (state._tag === "Unconfigured") {
				return new StageNotConfigured({});
			}
			if (state._tag !== "Idle") {
				return new StageBusy({
					phase: stagePhaseOf(state),
					activeRunId: state.activeRunId,
				});
			}
			if (state.currentBuildDigest === null) {
				return new NoCurrentBuildToReverify({});
			}
			return [
				new StageReverificationStarted({
					deliveryRunId: cmd.deliveryRunId,
					buildDigest: state.currentBuildDigest,
					campId: state.config.campId,
					flowTarget: state.config.flowTarget,
					startedAtMs: cmd.nowMs,
				}),
			];
		},
		AbortStageVerification: (state, cmd) => {
			if (state._tag === "Unconfigured") {
				return new StageNotConfigured({});
			}
			if (state._tag !== "Verifying") {
				return new StageNotVerifying({ phase: stagePhaseOf(state) });
			}
			const aborted = new StageVerificationAborted({
				deliveryRunId: state.activeRunId,
				buildDigest: state.activeBuildDigest,
				reason: cmd.reason,
			});
			if (state.pending !== null) {
				return [
					aborted,
					buildPromotionStartEvent(
						state.config,
						state.pending.deliveryRunId,
						state.pending.buildDigest,
						state.currentBuildDigest,
						state.currentRevision,
						state.pending.requestedAtMs,
						state.pending.originSlot ?? DEFAULT_ORIGIN_SLOT,
						state.pending.trigger ?? "manual",
						state.pending.isLatestCandidate ?? true,
					),
				];
			}
			return [aborted];
		},
	},
	evolve: {
		CdStageConfigured: (state, event) =>
			state._tag === "Unconfigured"
				? {
						_tag: "Idle" as const,
						config: event.config,
						currentBuildDigest: null,
						currentRevision: null,
						currentVerified: false,
						lastVerifiedAtMs: null,
						slots: syncSlotsForConfig(event.config, []),
					}
				: {
						...state,
						config: event.config,
						slots: syncSlotsForConfig(event.config, state.slots),
					},
		StagePromotionStarted: (state, event) =>
			state._tag === "Unconfigured"
				? state
				: {
						_tag: "Promoting" as const,
						config: state.config,
						activeRunId: event.deliveryRunId,
						activeBuildDigest: event.buildDigest,
						activeOriginSlot: event.originSlot ?? DEFAULT_ORIGIN_SLOT,
						activeTrigger: event.trigger ?? "manual",
						activeIsLatestCandidate: event.isLatestCandidate ?? true,
						currentBuildDigest: state.currentBuildDigest,
						currentRevision: state.currentRevision,
						currentVerified: state.currentVerified,
						lastVerifiedAtMs: state.lastVerifiedAtMs,
						slots: state.slots,
						pending: null,
					},
		StagePromotionQueued: (state, event) =>
			hasActiveRun(state)
				? {
						...state,
						pending: {
							deliveryRunId: event.deliveryRunId,
							buildDigest: event.buildDigest,
							requestedAtMs: event.requestedAtMs,
							originSlot: event.originSlot ?? DEFAULT_ORIGIN_SLOT,
							trigger: event.trigger ?? "manual",
							isLatestCandidate: event.isLatestCandidate ?? true,
						},
					}
				: state,
		StagePromotionSuperseded: (state) => state,
		StageEnteredVerifying: (state) =>
			state._tag === "Promoting"
				? {
						_tag: "Verifying" as const,
						config: state.config,
						activeRunId: state.activeRunId,
						activeBuildDigest: state.activeBuildDigest,
						activeOriginSlot: state.activeOriginSlot,
						activeTrigger: state.activeTrigger,
						activeIsLatestCandidate: state.activeIsLatestCandidate,
						currentBuildDigest: state.currentBuildDigest,
						currentRevision: state.currentRevision,
						currentVerified: state.currentVerified,
						lastVerifiedAtMs: state.lastVerifiedAtMs,
						slots: state.slots,
						pending: state.pending,
					}
				: state,
		StagePromotionCompleted: (state, event) =>
			hasActiveRun(state)
				? {
						_tag: "Idle" as const,
						config: state.config,
						currentBuildDigest: event.buildDigest,
						currentRevision: event.appliedRevision ?? state.currentRevision,
						currentVerified: true,
						lastVerifiedAtMs: event.qualifiedAtMs,
						slots: updateSlotStatus(
							state.slots,
							event.originSlot ?? state.activeOriginSlot,
							{
								currentBuildDigest: event.buildDigest,
								lastVerifiedAtMs: event.qualifiedAtMs,
							},
						),
					}
				: state,
		StageAutoPromotionHoldSet: (state, event) =>
			state._tag === "Unconfigured"
				? state
				: {
						...state,
						slots: updateSlotStatus(state.slots, event.originSlot, {
							autoPromotionHeld: true,
							heldBuildDigest: event.buildDigest,
						}),
					},
		StageAutoPromotionHoldCleared: (state, event) =>
			state._tag === "Unconfigured"
				? state
				: {
						...state,
						slots: updateSlotStatus(state.slots, event.originSlot, {
							autoPromotionHeld: false,
							heldBuildDigest: null,
						}),
					},
		StagePromotionFailed: (state) =>
			hasActiveRun(state)
				? {
						_tag: "Idle" as const,
						config: state.config,
						currentBuildDigest: state.currentBuildDigest,
						currentRevision: state.currentRevision,
						currentVerified: state.currentVerified,
						lastVerifiedAtMs: state.lastVerifiedAtMs,
						slots: state.slots,
					}
				: state,
		StageReverificationStarted: (state, event) =>
			state._tag === "Idle"
				? {
						_tag: "Verifying" as const,
						config: state.config,
						activeRunId: event.deliveryRunId,
						activeBuildDigest: event.buildDigest,
						activeOriginSlot: DEFAULT_ORIGIN_SLOT,
						activeTrigger: "manual" as const,
						activeIsLatestCandidate: true,
						currentBuildDigest: state.currentBuildDigest,
						currentRevision: state.currentRevision,
						currentVerified: state.currentVerified,
						lastVerifiedAtMs: state.lastVerifiedAtMs,
						slots: state.slots,
						pending: null,
					}
				: state,
		StageVerificationAborted: (state) =>
			state._tag === "Verifying"
				? {
						_tag: "Idle" as const,
						config: state.config,
						currentBuildDigest: state.currentBuildDigest,
						currentRevision: state.currentRevision,
						currentVerified: false,
						lastVerifiedAtMs: state.lastVerifiedAtMs,
						slots: state.slots,
					}
				: state,
	},
}) {}
