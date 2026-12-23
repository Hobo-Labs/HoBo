import { BuildOrigin } from "../_generated/cd_pb.js";

export const PIPELINE_REASON = Object.freeze({
	invalid: "pipeline-invalid",
	targets: "pipeline-node-targets",
	cycle: "pipeline-cycle",
	noSource: "pipeline-node-without-source",
	unknownSource: "pipeline-unknown-source",
	unknownUpstream: "pipeline-unknown-upstream",
	duplicateUpstream: "pipeline-duplicate-upstream",
	unknownCamp: "pipeline-unknown-camp",
	campOutsideProject: "pipeline-camp-outside-project",
	campNotManaged: "pipeline-camp-not-managed",
	duplicateCamp: "pipeline-camp-in-two-nodes",
	unknownPlacement: "pipeline-unknown-placement",
	unknownGroup: "pipeline-unknown-mandatory-group",
	placedFieldOnList: "pipeline-placed-field-on-list-node",
	previewNotLeaf: "pipeline-preview-not-leaf",
	matchUpstream: "pipeline-match-upstream-needs-one-upstream",
	availability: "pipeline-availability-invalid",
	policyMode: "pipeline-policy-mode-invalid",
	bindleTaken: "pipeline-bindle-has-pipeline",
	unauthorized: "pipeline-action-unauthorized",
	proposalOnly: "pipeline-proposal-only",
	conflict: "pipeline-journal-conflict",
	originBuildUnavailable: "pipeline-origin-build-unavailable",
	promotionBlocked: "pipeline-promotion-blocked",
} as const);

export const PIPELINE_METRIC = Object.freeze({
	applied: "hobo.cd.pipeline.applied",
	refused: "hobo.cd.pipeline.refused",
	buildAvailable: "hobo.cd.pipeline.build_available",
	promotionRequested: "hobo.cd.pipeline.promotion_requested",
	promotionRefused: "hobo.cd.pipeline.promotion_refused",
	fanoutStarted: "hobo.cd.pipeline.fanout_started",
	blocked: "hobo.cd.pipeline.tick_blocked",
	autoPromotionHeld: "hobo.cd.pipeline.auto_promotion_held",
	unreadable: "hobo.cd.pipeline.unreadable",
} as const);

export const ORIGIN_SOURCES: ReadonlyMap<string, BuildOrigin> = new Map([
	["origin:manifest", BuildOrigin.MANIFEST],
	["origin:attestation", BuildOrigin.ATTESTATION],
	["origin:cdevent", BuildOrigin.CDEVENT],
	["origin:hobo-ci", BuildOrigin.HOBO_CI],
	["origin:local-build", BuildOrigin.LOCAL_BUILD],
]);

export const PROJECT_LABEL = "hobo.cd/project" as const;
