import {
	AutoPromotion,
	type BuildRecord,
	type PipelineNodeRecord,
	type PipelineRecord,
} from "../_generated/cd_pb.js";
import type { NodeAvailability } from "./availability.js";

export type PromotionCandidate = Readonly<{
	build: BuildRecord;
	availability: NodeAvailability;
}>;

export function autoPromotionBuildId(
	pipeline: PipelineRecord,
	node: PipelineNodeRecord,
	list: readonly PromotionCandidate[],
	currentByNode: ReadonlyMap<string, string>,
	stableBuildId: string | undefined,
): string | undefined {
	if (
		node.autoPromotion === AutoPromotion.DISABLED ||
		node.autoPromotion === AutoPromotion.UNSPECIFIED
	)
		return undefined;
	switch (node.autoPromotion) {
		case AutoPromotion.NEWEST:
			return list[0]?.build.buildId;
		case AutoPromotion.MATCH_UPSTREAM: {
			const upstream = node.fromNodes[0];
			const current = upstream
				? currentByNode.get(`${pipeline.name}|${upstream}`)
				: undefined;
			const match = list.find(
				(candidate) =>
					candidate.build.buildId === current && candidate.availability.lineage,
			);
			return match?.build.buildId;
		}
		case AutoPromotion.MATCH_NODE:
			return stableBuildId;
		default:
			return undefined;
	}
}
