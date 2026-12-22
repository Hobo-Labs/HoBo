export function stagePromotion(
	aggregateId: string,
	deliveryRunId: string,
	freightDigest: string,
	appliedRevision: string,
) {
	const flowTarget = "target",
		campId = "camp",
		summary = "healthy",
		qualifiedAtMs = 50;
	return [
		{
			_tag: "ConfigureCdStage",
			aggregateId,
			config: {
				warehouseId: "warehouse",
				upstreamStages: [],
				availabilityStrategy: "direct",
				quorumCount: null,
				requiredSoakMs: 0,
				autoPromotion: "newest",
				deliveryFlow: "gitops-pull",
				flowTarget,
				campId,
				requiresApproval: false,
				implicitHealthVerification: true,
				triggerPullSync: false,
			},
		},
		{
			_tag: "RequestStagePromotion",
			aggregateId,
			deliveryRunId,
			freightDigest,
			nowMs: 10,
			upstreamQualifications: [],
			manualApprovalExpiresAtMs: null,
		},
		{ _tag: "MarkStageVerifying", aggregateId, deliveryRunId },
		{
			_tag: "CompleteStagePromotion",
			aggregateId,
			deliveryRunId,
			appliedRevision,
			qualifiedAtMs,
			summary,
		},
	] as const;
}
