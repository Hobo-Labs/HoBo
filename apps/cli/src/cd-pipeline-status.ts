import {
	type AutoPromotionHold,
	type CampId,
	type ContinuousDelivery,
	type FreightId,
	type PipelineNodeRecord,
	type PromotionRecord,
	PromotionState,
	ReconcileStatus,
} from "@hobo/cd-core";

const MOVING: ReadonlySet<PromotionState> = new Set([
	PromotionState.QUEUED,
	PromotionState.RESOLVING,
	PromotionState.AWAITING_APPROVAL,
	PromotionState.AWAITING_WINDOW,
	PromotionState.APPLYING,
	PromotionState.ROLLING_OUT,
	PromotionState.VERIFYING,
]);

function isMoving(promotion: PromotionRecord): boolean {
	return MOVING.has(promotion.state);
}

export async function stageCamps(
	cd: ContinuousDelivery,
	pipeline: string,
	node: PipelineNodeRecord,
) {
	const qualified = node.placement
		? await cd.fanout.qualified({ pipeline, node: node.name })
		: undefined;
	const campIds: readonly string[] = qualified?.decision
		? [
				...new Set(qualified.decision.groups.flatMap((group) => group.campIds)),
			].sort()
		: (qualified?.qualifiedCampIds ?? node.campIds);
	return { qualified, campIds };
}

function isCampId(id: string): id is CampId {
	return id !== "";
}

function isFreightId(id: string): id is FreightId {
	return id !== "";
}

type Build = Readonly<{ freightId: string; alias?: string }>;

async function readEnvironment(
	cd: ContinuousDelivery,
	campId: CampId,
	limit: number,
	buildOf: (freightId: string) => Promise<Build>,
) {
	const [desired, observed, promotions] = await Promise.all([
		cd.desired.current(campId),
		cd.desired.status(campId),
		cd.promotions.list({ campId, limit }),
	]);
	return {
		campId,
		...(desired ? { build: await buildOf(desired.freightId) } : undefined),
		desired,
		observed,
		promotions,
	};
}

type Environment = Awaited<ReturnType<typeof readEnvironment>>;

type Movement = Readonly<{
	promotionId: string;
	state: string;
	build: Build;
	targetCampIds: readonly string[];
	reasons: PromotionRecord["reasons"];
}>;

type Stage = Readonly<{
	name: string;
	fromSources: readonly string[];
	fromNodes: readonly string[];
	camps: readonly Readonly<{ campId: string; build?: Build }>[];
	moving: readonly Movement[];
	waiting: readonly Build[];
	holds: readonly AutoPromotionHold[];
}>;

export type PipelineStatus = Readonly<{
	camps: readonly Environment[];
	pipelines: readonly Readonly<{ name: string; stages: readonly Stage[] }>[];
}>;

export async function readPipelineStatus(
	cd: ContinuousDelivery,
	input: Readonly<{
		campIds: readonly CampId[];
		pipeline: string | undefined;
		limit: number;
	}>,
): Promise<PipelineStatus> {
	const builds = new Map<string, Promise<Build>>();
	const buildOf = (freightId: string): Promise<Build> => {
		const known = builds.get(freightId);
		if (known) return known;
		const freight = isFreightId(freightId)
			? cd.freight.get(freightId)
			: Promise.resolve(undefined);
		const read = freight.then((record) =>
			record?.alias ? { freightId, alias: record.alias } : { freightId },
		);
		builds.set(freightId, read);
		return read;
	};
	const [records, holds, inventory] = await Promise.all([
		cd.pipelines.list(),
		cd.pipelines.autoPromotionHolds(),
		cd.inventory.list(),
	]);
	const selected = new Set<string>(input.campIds);
	const located = await Promise.all(
		records
			.filter(({ name }) => !input.pipeline || name === input.pipeline)
			.map(async (record) => ({
				record,
				nodes: await Promise.all(
					record.nodes.map(async (node) => ({
						node,
						campIds: (await stageCamps(cd, record.name, node)).campIds,
					})),
				),
			})),
	);
	const pipelines = located.filter(
		({ nodes }) =>
			selected.size === 0 ||
			nodes.some(({ campIds }) => campIds.some((id) => selected.has(id))),
	);
	const staged = pipelines.flatMap(({ nodes }) =>
		nodes.flatMap(({ campIds }) => campIds),
	);
	const shown =
		selected.size > 0
			? [...selected]
			: input.pipeline
				? staged
				: [...inventory.map(({ topology }) => topology.campId), ...staged];
	const camps = await Promise.all(
		[...new Set<string>(shown)]
			.filter(isCampId)
			.map((campId) => readEnvironment(cd, campId, input.limit, buildOf)),
	);
	const moving = (await cd.promotions.list()).filter(isMoving);
	const readStage = async (
		pipeline: string,
		{ node, campIds }: (typeof located)[number]["nodes"][number],
	): Promise<Stage> => {
		const stageCampStates = await Promise.all(
			campIds.filter(isCampId).map(async (campId) => {
				const set = await cd.desired.current(campId);
				return set
					? { campId, build: await buildOf(set.freightId) }
					: { campId };
			}),
		);
		const here = moving.filter(
			(promotion) =>
				promotion.pipeline === pipeline && promotion.node === node.name,
		);
		const placed = new Set([
			...stageCampStates.map(({ build }) => build?.freightId),
			...here.map(({ freightId }) => freightId),
		]);
		const available = await cd.pipelines.available({
			pipeline,
			node: node.name,
		});
		return {
			name: node.name,
			fromSources: node.fromSources,
			fromNodes: node.fromNodes,
			camps: stageCampStates,
			moving: await Promise.all(
				here.map(async (promotion) => ({
					promotionId: promotion.promotionId,
					state: PromotionState[promotion.state],
					build: await buildOf(promotion.freightId),
					targetCampIds: promotion.targetCampIds,
					reasons: promotion.reasons,
				})),
			),
			waiting: await Promise.all(
				available
					.filter(({ freightId }) => !placed.has(freightId))
					.map(({ freightId }) => buildOf(freightId)),
			),
			holds: holds.filter(
				(hold) => hold.pipeline === pipeline && hold.node === node.name,
			),
		};
	};
	return {
		camps,
		pipelines: await Promise.all(
			pipelines.map(async ({ record, nodes }) => ({
				name: record.name,
				stages: await Promise.all(
					nodes.map((entry) => readStage(record.name, entry)),
				),
			})),
		),
	};
}

function label(build: Build | undefined): string {
	return build ? (build.alias ?? build.freightId) : "nothing";
}

function phrase(state: string): string {
	return state.toLowerCase().replaceAll("_", " ");
}

function environmentLine(camp: Environment): string {
	const observed =
		camp.observed && camp.observed.setId === camp.desired?.setId
			? ReconcileStatus[camp.observed.status]
			: undefined;
	const settled = observed ? ` (${phrase(observed)})` : "";
	const moving = camp.promotions
		.filter(isMoving)
		.map(
			({ promotionId, state }) =>
				`; ${promotionId} ${phrase(PromotionState[state])}`,
		)
		.join("");
	return `  ${camp.campId}: ${label(camp.build)}${camp.desired ? settled : ""}${moving}`;
}

function stageLines(stage: Stage): readonly string[] {
	const running = [...new Set(stage.camps.map(({ build }) => label(build)))];
	return [
		`  ${stage.name}: ${running.join(", ") || "no environments"}`,
		...stage.moving.map(
			(move) =>
				`    ${label(move.build)} -> ${move.targetCampIds.join(", ")}: ${phrase(move.state)} (${move.promotionId})`,
		),
		...(stage.waiting.length > 0
			? [`    ready to promote: ${stage.waiting.map(label).join(", ")}`]
			: []),
		...stage.holds.map(
			(hold) => `    automatic promotion held at ${hold.freightId}`,
		),
	];
}

export function pipelineStatusLines(status: PipelineStatus) {
	const moving = new Set(
		[
			...status.camps.flatMap(({ promotions }) => promotions.filter(isMoving)),
			...status.pipelines.flatMap(({ stages }) =>
				stages.flatMap((stage) => stage.moving),
			),
		].map(({ promotionId }) => promotionId),
	);
	return {
		summary: `${status.camps.length} environment(s), ${status.pipelines.length} pipeline(s), ${moving.size} promotion(s) in flight`,
		text: [
			"Environments",
			...(status.camps.length > 0
				? status.camps.map(environmentLine)
				: ["  (none)"]),
			...status.pipelines.flatMap((pipeline) => [
				`Pipeline ${pipeline.name}`,
				...pipeline.stages.flatMap(stageLines),
			]),
		].join("\n"),
	};
}
