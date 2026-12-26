import {
	type AutoPromotionHold,
	type BuildId,
	type CampId,
	type ContinuousDelivery,
	FanoutState,
	type PipelineNodeRecord,
	type PromotionRecord,
	PromotionState,
	ReconcileStatus,
} from "@hobo/cd-core";
import type { ComposedContinuousDelivery } from "@hobo/cd-core/compose";
import {
	type NodeDelivery,
	type OpenProposal,
	openProposals,
	readDeliverySnapshot,
	readNodeDelivery,
} from "@hobo/cd-core/service";

const MOVING: ReadonlySet<PromotionState> = new Set([
	PromotionState.QUEUED,
	PromotionState.RESOLVING,
	PromotionState.AWAITING_APPROVAL,
	PromotionState.AWAITING_WINDOW,
	PromotionState.APPLYING,
	PromotionState.ROLLING_OUT,
	PromotionState.VERIFYING,
]);

export function isMoving(promotion: PromotionRecord): boolean {
	return MOVING.has(promotion.state);
}

async function unfinishedDecision(
	cd: Pick<ContinuousDelivery, "fanout" | "placement">,
	stage: Readonly<{ pipeline: string; node: string }>,
) {
	const [latest] = await cd.fanout.list({ ...stage, limit: 1 });
	return latest && latest.state !== FanoutState.COMPLETED
		? cd.placement.decision(latest.decisionId)
		: undefined;
}

export async function stageCamps(
	cd: Pick<ContinuousDelivery, "fanout" | "placement">,
	pipeline: string,
	node: PipelineNodeRecord,
) {
	if (!node.placement) {
		const campIds: readonly string[] = node.campIds;
		return { campIds };
	}
	const stage = { pipeline, node: node.name };
	const [qualified, unfinished] = await Promise.all([
		cd.fanout.qualified(stage),
		unfinishedDecision(cd, stage),
	]);
	const decisions = [qualified.decision, unfinished].filter(
		(decision) => decision !== undefined,
	);
	const placed = decisions.flatMap(({ groups }) =>
		groups.flatMap((group) => group.campIds),
	);
	const campIds: readonly string[] =
		decisions.length > 0
			? [...new Set(placed)].sort()
			: qualified.qualifiedCampIds;
	return { qualified, decision: decisions.at(-1), campIds };
}

export function isCampId(id: string): id is CampId {
	return id !== "";
}

function isBuildId(id: string): id is BuildId {
	return id !== "";
}

type Build = Readonly<{ buildId: string; alias?: string }>;

async function readEnvironment(
	cd: ContinuousDelivery,
	campId: CampId,
	limit: number,
	buildOf: (buildId: string) => Promise<Build>,
) {
	const [desired, observed, promotions] = await Promise.all([
		cd.desired.current(campId),
		cd.desired.status(campId),
		cd.promotions.list({ campId, limit }),
	]);
	return {
		campId,
		...(desired ? { build: await buildOf(desired.buildId) } : undefined),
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
	delivery: NodeDelivery;
}>;

export type PipelineStatus = Readonly<{
	camps: readonly Environment[];
	pipelines: readonly Readonly<{ name: string; stages: readonly Stage[] }>[];
	proposals: readonly OpenProposal[];
}>;

export async function readPipelineStatus(
	cd: ContinuousDelivery & Pick<ComposedContinuousDelivery, "deliveryActions">,
	input: Readonly<{
		campIds: readonly CampId[];
		pipeline: string | undefined;
		limit: number;
	}>,
): Promise<PipelineStatus> {
	const builds = new Map<string, Promise<Build>>();
	const buildOf = (buildId: string): Promise<Build> => {
		const known = builds.get(buildId);
		if (known) return known;
		const build = isBuildId(buildId)
			? cd.build.get(buildId)
			: Promise.resolve(undefined);
		const read = build.then((record) =>
			record?.alias ? { buildId, alias: record.alias } : { buildId },
		);
		builds.set(buildId, read);
		return read;
	};
	const [records, snapshot, inventory, proposals] = await Promise.all([
		cd.pipelines.list(),
		readDeliverySnapshot(cd),
		cd.inventory.list(),
		cd.deliveryActions.proposals(),
	]);
	const { holds } = snapshot;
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
	const moving = snapshot.promotions.filter(isMoving);
	const everywhere = selected.size === 0 && !input.pipeline;
	const onCamps = await Promise.all(
		camps.map(({ build }) =>
			build && isBuildId(build.buildId)
				? cd.build.get(build.buildId)
				: undefined,
		),
	);
	const apps = new Set(
		everywhere
			? proposals.map(({ proposal }) => proposal.app)
			: [
					...pipelines.map(({ record }) => record.bindle),
					...onCamps.flatMap((build) => build?.manifest?.bindle ?? []),
				],
	);
	const readStage = async (
		pipeline: string,
		{ node, campIds }: (typeof located)[number]["nodes"][number],
	): Promise<Stage> => {
		const stageCampStates = await Promise.all(
			campIds.filter(isCampId).map(async (campId) => {
				const set = await cd.desired.current(campId);
				return set ? { campId, build: await buildOf(set.buildId) } : { campId };
			}),
		);
		const here = moving.filter(
			(promotion) =>
				promotion.pipeline === pipeline && promotion.node === node.name,
		);
		const placed = new Set([
			...stageCampStates.map(({ build }) => build?.buildId),
			...here.map(({ buildId }) => buildId),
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
					build: await buildOf(promotion.buildId),
					targetCampIds: promotion.targetCampIds,
					reasons: promotion.reasons,
				})),
			),
			waiting: await Promise.all(
				available
					.filter(({ buildId }) => !placed.has(buildId))
					.map(({ buildId }) => buildOf(buildId)),
			),
			holds: holds.filter(
				(hold) => hold.pipeline === pipeline && hold.node === node.name,
			),
			delivery: await readNodeDelivery(
				cd,
				{
					pipeline,
					node,
					camps: stageCampStates.map(({ campId, build }) => ({
						campId,
						buildId: build?.buildId,
					})),
				},
				snapshot,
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
		proposals: [...apps].flatMap((app) => openProposals(proposals, app)),
	};
}

function label(build: Build | undefined): string {
	return build ? (build.alias ?? build.buildId) : "nothing";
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

function duration(ms: number): string {
	const minutes = Math.ceil(ms / 60_000);
	const hours = Math.floor(minutes / 60);
	return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

function deliveryLines({
	candidates,
	exemptions,
	verifications,
	finished,
}: NodeDelivery): readonly string[] {
	const nameOf = (id: string) =>
		candidates.find(({ buildId }) => buildId === id)?.alias || id;
	const newest = verifications.filter(
		({ campId }, index) =>
			verifications.findIndex((run) => run.campId === campId) === index,
	);
	const last = finished[0];
	const cause = last?.reasons.at(-1)?.message;
	return [
		...candidates
			.filter(({ lineage }) => lineage === "soaking")
			.map(
				({ buildId, alias, remainingSoakMs }) =>
					`    ${alias || buildId} is soaking: ${duration(remainingSoakMs)} left`,
			),
		...exemptions.map(
			({ buildId, campId, approvedBy, expiresAt, reason }) =>
				`    ${nameOf(buildId)} may skip earlier stages in ${campId} until ${expiresAt}: ${reason} (${approvedBy})`,
		),
		...newest.map(
			({ verificationId, campId, verdict, reasons }) =>
				`    verification in ${campId}: ${phrase(verdict)}${reasons[0] ? `, ${reasons[0].message}` : ""} (${verificationId})`,
		),
		...(last && last.state !== "PROMOTED"
			? [
					`    last change ${phrase(last.state)}${cause ? `: ${cause}` : ""} (${last.promotionId})`,
				]
			: []),
	];
}

function proposalLine(proposal: OpenProposal): string {
	const { proposalId, verb, subject, reason, proposedBy } = proposal;
	return `  ${verb} ${subject}: ${reason} (${proposalId} by ${proposedBy})`;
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
			(hold) => `    automatic promotion held at ${hold.buildId}`,
		),
		...deliveryLines(stage.delivery),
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
			...(status.proposals.length > 0
				? ["Proposed actions", ...status.proposals.map(proposalLine)]
				: []),
		].join("\n"),
	};
}
