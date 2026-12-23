import {
	AutoPromotion,
	Availability,
	type ContinuousDelivery,
	type PipelineNodeRecord,
} from "@hobo/cd-core";
import type { PipelineGraph } from "@hobo/mcp";
import { isCampId, stageCamps } from "./cd-pipeline-status.js";

export type PipelineGraphSource = Pick<
	ContinuousDelivery,
	"pipelines" | "fanout" | "desired"
>;

type GraphNode = PipelineGraph["nodes"][number];

const AUTO_PROMOTION = {
	[AutoPromotion.UNSPECIFIED]: undefined,
	[AutoPromotion.DISABLED]: "AUTO_PROMOTION_DISABLED",
	[AutoPromotion.NEWEST]: "AUTO_PROMOTION_NEWEST",
	[AutoPromotion.MATCH_UPSTREAM]: "AUTO_PROMOTION_MATCH_UPSTREAM",
	[AutoPromotion.MATCH_NODE]: "AUTO_PROMOTION_MATCH_NODE",
} as const satisfies Record<
	AutoPromotion,
	GraphNode["autoPromotion"] | undefined
>;

const AVAILABILITY = {
	[Availability.UNSPECIFIED]: undefined,
	[Availability.ONE_OF]: "AVAILABILITY_ONE_OF",
	[Availability.ALL]: "AVAILABILITY_ALL",
	[Availability.QUORUM]: "AVAILABILITY_QUORUM",
} as const satisfies Record<
	Availability,
	GraphNode["availability"] | undefined
>;

function autoPromotionOf(value: AutoPromotion) {
	const autoPromotion = AUTO_PROMOTION[value];
	return autoPromotion ? { autoPromotion } : undefined;
}

function availabilityOf(value: Availability) {
	const availability = AVAILABILITY[value];
	return availability ? { availability } : undefined;
}

async function graphNode(
	cd: PipelineGraphSource,
	pipeline: string,
	node: PipelineNodeRecord,
	holds: GraphNode["holds"],
): Promise<GraphNode> {
	const [available, { qualified, campIds }] = await Promise.all([
		cd.pipelines.available({ pipeline, node: node.name }),
		stageCamps(cd, pipeline, node),
	]);
	const camps = await Promise.all(
		campIds.filter(isCampId).map(async (campId) => {
			const set = await cd.desired.current(campId);
			return {
				campId,
				...(set ? { buildId: set.buildId, setId: set.setId } : undefined),
			};
		}),
	);
	return {
		name: node.name,
		fromSources: [...node.fromSources],
		fromNodes: [...node.fromNodes],
		originSlots: node.originSlots.map((slot) => ({
			name: slot.name,
			fromSources: [...slot.fromSources],
			...autoPromotionOf(slot.autoPromotion),
		})),
		holds: holds.filter((hold) => hold.node === node.name),
		...availabilityOf(node.availability),
		...autoPromotionOf(node.autoPromotion),
		available: available.map((build) => ({
			pipeline: build.pipeline,
			node: build.node,
			buildId: build.buildId,
			via: [...build.via],
			...(build.availableAt ? { availableAt: build.availableAt } : undefined),
		})),
		camps,
		...(node.placement ? { placement: node.placement } : undefined),
		...(qualified?.decision
			? { decisionId: qualified.decision.decisionId }
			: undefined),
		...(qualified
			? {
					qualified: {
						campIds: [...qualified.qualifiedCampIds],
						...(qualified.stableBuildId
							? { buildId: qualified.stableBuildId }
							: undefined),
					},
				}
			: undefined),
	};
}

export async function readPipelineGraph(
	cd: PipelineGraphSource,
	name: string,
): Promise<PipelineGraph | undefined> {
	const pipeline = await cd.pipelines.get(name);
	if (!pipeline) return;
	const holds = (await cd.pipelines.autoPromotionHolds())
		.filter((hold) => hold.pipeline === name)
		.map(({ slot, pipeline, node, buildId, heldAtMs }) => ({
			...(slot ? { slot } : undefined),
			pipeline,
			node,
			buildId,
			heldAtMs,
		}));
	const nodes: GraphNode[] = [];
	for (const node of pipeline.nodes)
		nodes.push(await graphNode(cd, name, node, holds));
	return { pipeline: name, nodes };
}
