import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import {
	ApproverId,
	BuildAlias,
	BuildArtifactRef,
	BuildDigest,
	DeliveryRunId,
	EpochMs,
	NonEmptyReason,
	StageId,
	WarehouseId,
} from "./ids.js";

export const StageQualificationRecord = Schema.Struct({
	stageId: StageId,
	deliveryRunId: DeliveryRunId,
	qualifiedAtMs: EpochMs,
	summary: NonEmptyReason,
});
export type StageQualificationRecord = typeof StageQualificationRecord.Type;

export const StageManualApprovalRecord = Schema.Struct({
	stageId: StageId,
	approver: ApproverId,
	reason: NonEmptyReason,
	approvedAtMs: EpochMs,
	expiresAtMs: EpochMs,
});
export type StageManualApprovalRecord = typeof StageManualApprovalRecord.Type;

export class BuildAlreadyRecorded extends Domain.Rejection(
	"BuildAlreadyRecorded",
	{
		alias: BuildAlias,
	},
) {}

export class BuildNotRecorded extends Domain.Rejection(
	"BuildNotRecorded",
	{},
) {}

export class BuildAlreadyYanked extends Domain.Rejection("BuildAlreadyYanked", {
	reason: NonEmptyReason,
}) {}

export class ApprovalExpiryInvalid extends Domain.Rejection(
	"ApprovalExpiryInvalid",
	{
		approvedAtMs: EpochMs,
		expiresAtMs: EpochMs,
	},
) {}

export class BuildRecorded extends Domain.Event("BuildRecorded", {
	warehouseId: WarehouseId,
	alias: BuildAlias,
	artifacts: Schema.NonEmptyArray(BuildArtifactRef),
	recordedAtMs: EpochMs,
}) {}

export class BuildAliasUpdated extends Domain.Event("BuildAliasUpdated", {
	previousAlias: BuildAlias,
	alias: BuildAlias,
}) {}

export class BuildQualifiedInStage extends Domain.Event(
	"BuildQualifiedInStage",
	{
		stageId: StageId,
		deliveryRunId: DeliveryRunId,
		qualifiedAtMs: EpochMs,
		summary: NonEmptyReason,
	},
) {}

export class BuildManuallyApproved extends Domain.Event(
	"BuildManuallyApproved",
	{
		stageId: StageId,
		approver: ApproverId,
		reason: NonEmptyReason,
		approvedAtMs: EpochMs,
		expiresAtMs: EpochMs,
	},
) {}

export class BuildYanked extends Domain.Event("BuildYanked", {
	reason: NonEmptyReason,
	yankedAtMs: EpochMs,
}) {}

export class RecordBuild extends Domain.Command(
	"RecordBuild",
	{
		input: {
			aggregateId: BuildDigest,
			warehouseId: WarehouseId,
			alias: BuildAlias,
			artifacts: Schema.NonEmptyArray(BuildArtifactRef),
			recordedAtMs: EpochMs,
		},
		events: [BuildRecorded],
		rejects: [BuildAlreadyRecorded],
	},
	{
		description:
			"Record an immutable content-addressed build bundle discovered from a Warehouse.",
	},
) {}

export class SetBuildAlias extends Domain.Command(
	"SetBuildAlias",
	{
		input: { aggregateId: BuildDigest, alias: BuildAlias },
		events: [BuildAliasUpdated],
		rejects: [BuildNotRecorded, BuildAlreadyYanked],
	},
	{
		description:
			"Assign or update the human-readable alias for an active build bundle.",
	},
) {}

export class RecordBuildQualification extends Domain.Command(
	"RecordBuildQualification",
	{
		input: {
			aggregateId: BuildDigest,
			stageId: StageId,
			deliveryRunId: DeliveryRunId,
			qualifiedAtMs: EpochMs,
			summary: NonEmptyReason,
		},
		events: [BuildQualifiedInStage],
		rejects: [BuildNotRecorded, BuildAlreadyYanked],
	},
	{
		description:
			"Record verified qualification of a build bundle in a Stage to unlock downstream lineage.",
	},
) {}

export class ApproveBuildForStage extends Domain.Command(
	"ApproveBuildForStage",
	{
		input: {
			aggregateId: BuildDigest,
			stageId: StageId,
			approver: ApproverId,
			reason: NonEmptyReason,
			approvedAtMs: EpochMs,
			expiresAtMs: EpochMs,
		},
		events: [BuildManuallyApproved],
		rejects: [BuildNotRecorded, BuildAlreadyYanked, ApprovalExpiryInvalid],
	},
	{
		description:
			"Grant an expiring manual approval allowing builds to bypass upstream verification for one Stage.",
	},
) {}

export class YankBuild extends Domain.Command(
	"YankBuild",
	{
		input: {
			aggregateId: BuildDigest,
			reason: NonEmptyReason,
			yankedAtMs: EpochMs,
		},
		events: [BuildYanked],
		rejects: [BuildNotRecorded, BuildAlreadyYanked],
	},
	{
		description: "Mark a build bundle unusable for future Stage promotions.",
	},
) {}

export const CdBuildState = Schema.Union([
	Schema.TaggedStruct("Unrecorded", {}),
	Schema.TaggedStruct("Active", {
		warehouseId: WarehouseId,
		alias: BuildAlias,
		artifacts: Schema.NonEmptyArray(BuildArtifactRef),
		recordedAtMs: EpochMs,
		qualifications: Schema.Array(StageQualificationRecord),
		approvals: Schema.Array(StageManualApprovalRecord),
	}),
	Schema.TaggedStruct("Yanked", {
		warehouseId: WarehouseId,
		alias: BuildAlias,
		reason: NonEmptyReason,
		yankedAtMs: EpochMs,
	}),
]).pipe(Schema.toTaggedUnion("_tag"));
export type CdBuildState = typeof CdBuildState.Type;

export class CdBuild extends Domain.Aggregate("CdBuild", {
	id: BuildDigest,
	state: CdBuildState,
	initial: { _tag: "Unrecorded" },
	keyOf: (command) => command.aggregateId,
	commands: [
		RecordBuild,
		SetBuildAlias,
		RecordBuildQualification,
		ApproveBuildForStage,
		YankBuild,
	],

	transitions: {
		warehouseBound: ({ before, after }) =>
			before._tag === "Unrecorded" ||
			(after._tag !== "Unrecorded" && before.warehouseId === after.warehouseId),
		yankIsFinal: ({ before, after, command }) =>
			before._tag !== "Yanked" &&
			(after._tag !== "Yanked" ||
				(before._tag === "Active" &&
					command._tag === "YankBuild" &&
					after.reason === command.reason)),
		qualificationHistory: ({ before, after, command }) =>
			before._tag !== "Active" ||
			after._tag !== "Active" ||
			after.qualifications.length ===
				before.qualifications.length +
					(command._tag === "RecordBuildQualification" &&
					!before.qualifications.some(
						(entry) =>
							entry.stageId === command.stageId &&
							entry.deliveryRunId === command.deliveryRunId,
					)
						? 1
						: 0),
	},
	decide: {
		RecordBuild: (state, cmd) => {
			if (state._tag !== "Unrecorded") {
				return new BuildAlreadyRecorded({ alias: state.alias });
			}
			return [
				new BuildRecorded({
					warehouseId: cmd.warehouseId,
					alias: cmd.alias,
					artifacts: cmd.artifacts,
					recordedAtMs: cmd.recordedAtMs,
				}),
			];
		},
		SetBuildAlias: (state, cmd) => {
			if (state._tag === "Unrecorded") {
				return new BuildNotRecorded({});
			}
			if (state._tag === "Yanked") {
				return new BuildAlreadyYanked({
					reason: state.reason,
				});
			}
			if (state.alias === cmd.alias) return [];
			return [
				new BuildAliasUpdated({
					previousAlias: state.alias,
					alias: cmd.alias,
				}),
			];
		},
		RecordBuildQualification: (state, cmd) => {
			if (state._tag === "Unrecorded") {
				return new BuildNotRecorded({});
			}
			if (state._tag === "Yanked") {
				return new BuildAlreadyYanked({
					reason: state.reason,
				});
			}
			const alreadyQualified = state.qualifications.some(
				(entry) =>
					entry.stageId === cmd.stageId &&
					entry.deliveryRunId === cmd.deliveryRunId,
			);
			if (alreadyQualified) return [];
			return [
				new BuildQualifiedInStage({
					stageId: cmd.stageId,
					deliveryRunId: cmd.deliveryRunId,
					qualifiedAtMs: cmd.qualifiedAtMs,
					summary: cmd.summary,
				}),
			];
		},
		ApproveBuildForStage: (state, cmd) => {
			if (state._tag === "Unrecorded") {
				return new BuildNotRecorded({});
			}
			if (state._tag === "Yanked") {
				return new BuildAlreadyYanked({
					reason: state.reason,
				});
			}
			if (cmd.expiresAtMs <= cmd.approvedAtMs) {
				return new ApprovalExpiryInvalid({
					approvedAtMs: cmd.approvedAtMs,
					expiresAtMs: cmd.expiresAtMs,
				});
			}
			return [
				new BuildManuallyApproved({
					stageId: cmd.stageId,
					approver: cmd.approver,
					reason: cmd.reason,
					approvedAtMs: cmd.approvedAtMs,
					expiresAtMs: cmd.expiresAtMs,
				}),
			];
		},
		YankBuild: (state, cmd) => {
			if (state._tag === "Unrecorded") {
				return new BuildNotRecorded({});
			}
			if (state._tag === "Yanked") {
				return new BuildAlreadyYanked({
					reason: state.reason,
				});
			}
			return [
				new BuildYanked({
					reason: cmd.reason,
					yankedAtMs: cmd.yankedAtMs,
				}),
			];
		},
	},
	evolve: {
		BuildRecorded: (_state, event) => ({
			_tag: "Active" as const,
			warehouseId: event.warehouseId,
			alias: event.alias,
			artifacts: event.artifacts,
			recordedAtMs: event.recordedAtMs,
			qualifications: [],
			approvals: [],
		}),
		BuildAliasUpdated: (state, event) =>
			state._tag === "Active"
				? {
						...state,
						alias: event.alias,
					}
				: state,
		BuildQualifiedInStage: (state, event) =>
			state._tag === "Active"
				? {
						...state,
						qualifications: [
							...state.qualifications,
							{
								stageId: event.stageId,
								deliveryRunId: event.deliveryRunId,
								qualifiedAtMs: event.qualifiedAtMs,
								summary: event.summary,
							},
						],
					}
				: state,
		BuildManuallyApproved: (state, event) =>
			state._tag === "Active"
				? {
						...state,
						approvals: [
							...state.approvals,
							{
								stageId: event.stageId,
								approver: event.approver,
								reason: event.reason,
								approvedAtMs: event.approvedAtMs,
								expiresAtMs: event.expiresAtMs,
							},
						],
					}
				: state,
		BuildYanked: (state, event) =>
			state._tag === "Active"
				? {
						_tag: "Yanked" as const,
						warehouseId: state.warehouseId,
						alias: state.alias,
						reason: event.reason,
						yankedAtMs: event.yankedAtMs,
					}
				: state,
	},
}) {}
