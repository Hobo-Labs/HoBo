import {
	type PipelineNodeRecord,
	type PromotionRecord,
	PromotionState,
	type ReasonRecord,
	VerificationVerdict,
} from "../_generated/cd_pb.js";
import type { BuildId, CampId, ContinuousDelivery } from "../ports.js";

const IN_FLIGHT: ReadonlySet<PromotionState> = new Set([
	PromotionState.QUEUED,
	PromotionState.RESOLVING,
	PromotionState.AWAITING_WINDOW,
	PromotionState.APPLYING,
	PromotionState.ROLLING_OUT,
	PromotionState.VERIFYING,
]);
const SHOWN = 5;

export type NodeDeliveryReads = Pick<
	ContinuousDelivery,
	"pipelines" | "promotions" | "verification"
>;

export type NodeDeliverySnapshot = Readonly<{
	promotions: readonly PromotionRecord[];
	holds: Awaited<
		ReturnType<ContinuousDelivery["pipelines"]["autoPromotionHolds"]>
	>;
}>;

type Reason = Readonly<
	Pick<ReasonRecord, "code" | "message" | "remediation" | "subject">
>;

type NodePromotion = Readonly<{
	promotionId: string;
	state: string;
	buildId: string;
	campIds: readonly string[];
	requestedBy: string;
	requestedAt: string;
	reasons: readonly Reason[];
}>;

export type NodeDelivery = Readonly<{
	holds: readonly Readonly<{
		slot?: string;
		buildId: string;
		heldAt: string;
	}>[];
	candidates: readonly Readonly<{
		buildId: string;
		alias: string;
		lineage: "ready" | "soaking" | "none";
		availableAt: string;
		remainingSoakMs: number;
	}>[];
	exemptions: readonly Readonly<{
		buildId: string;
		campId: string;
		approvedBy: string;
		approvedAt: string;
		expiresAt: string;
		reason: string;
	}>[];
	approvals: readonly NodePromotion[];
	moving: readonly NodePromotion[];
	finished: readonly NodePromotion[];
	verifications: readonly Readonly<{
		verificationId: string;
		campId: string;
		buildId: string;
		verdict: string;
		startedAt: string;
		finishedAt?: string;
		rerunOf?: string;
		requestedBy?: string;
		requestReason?: string;
		reasons: readonly Reason[];
	}>[];
}>;

function reasonsOf(reasons: readonly ReasonRecord[]): Reason[] {
	return reasons.map(({ code, message, remediation, subject }) => ({
		code,
		message,
		remediation,
		subject,
	}));
}

function promotionOf(record: PromotionRecord): NodePromotion {
	return {
		promotionId: record.promotionId,
		state: PromotionState[record.state],
		buildId: record.buildId,
		campIds: [...record.targetCampIds],
		requestedBy: record.requestedBy,
		requestedAt: record.requestedAt,
		reasons: reasonsOf(record.reasons),
	};
}

export async function readDeliverySnapshot(
	cd: Pick<ContinuousDelivery, "pipelines" | "promotions">,
): Promise<NodeDeliverySnapshot> {
	const [promotions, holds] = await Promise.all([
		cd.promotions.list(),
		cd.pipelines.autoPromotionHolds(),
	]);
	return { promotions, holds };
}

export async function readNodeDelivery(
	cd: NodeDeliveryReads,
	input: Readonly<{
		pipeline: string;
		node: Pick<PipelineNodeRecord, "name">;
		camps: readonly Readonly<{
			campId: string;
			buildId?: string | undefined;
		}>[];
	}>,
	snapshot: NodeDeliverySnapshot,
): Promise<NodeDelivery> {
	const { pipeline, node, camps } = input;
	const targets = new Set(camps.map(({ campId }) => campId));
	const here = snapshot.promotions.filter((promotion) =>
		promotion.pipeline === ""
			? promotion.targetCampIds.some((campId) => targets.has(campId))
			: promotion.pipeline === pipeline && promotion.node === node.name,
	);
	const moving = here.filter(({ state }) => IN_FLIGHT.has(state));
	const approvals = here.filter(
		({ state }) => state === PromotionState.AWAITING_APPROVAL,
	);
	const finished = here
		.filter(
			({ state }) =>
				state !== PromotionState.AWAITING_APPROVAL && !IN_FLIGHT.has(state),
		)
		.slice(0, SHOWN);
	const candidates =
		(await cd.pipelines.candidates?.({ pipeline, node: node.name })) ?? [];
	const verifications = await Promise.all(
		camps.map(async ({ campId, buildId }) => {
			const builds = new Set([
				...(buildId ? [buildId] : []),
				...moving
					.filter((promotion) => promotion.targetCampIds.includes(campId))
					.map((promotion) => promotion.buildId),
			]);
			const runs = await Promise.all(
				[...builds].map(
					async (id) =>
						(await cd.verification.list?.({
							campId: campId as CampId,
							buildId: id as BuildId,
							limit: SHOWN,
						})) ?? [],
				),
			);
			return runs.flat();
		}),
	);
	return {
		holds: snapshot.holds
			.filter((hold) => hold.pipeline === pipeline && hold.node === node.name)
			.map(({ slot, buildId, heldAtMs }) => ({
				...(slot && { slot }),
				buildId,
				heldAt: new Date(heldAtMs).toISOString(),
			})),
		candidates: candidates.map(
			({ buildId, alias, lineage, availableAtMs, remainingSoakMs }) => ({
				buildId,
				alias,
				lineage,
				availableAt: new Date(availableAtMs).toISOString(),
				remainingSoakMs,
			}),
		),
		exemptions: candidates.flatMap(({ exemptions }) =>
			exemptions.map((exemption) => ({
				buildId: exemption.buildId,
				campId: exemption.campId,
				approvedBy: exemption.approvedBy,
				approvedAt: exemption.approvedAt,
				expiresAt: exemption.expiresAt,
				reason: exemption.reason,
			})),
		),
		approvals: approvals.map(promotionOf),
		moving: moving.map(promotionOf),
		finished: finished.map(promotionOf),
		verifications: verifications.flat().map(({ result, rerun }) => ({
			verificationId: result.verificationId,
			campId: result.campId,
			buildId: result.buildId,
			verdict:
				result.verdict === VerificationVerdict.UNSPECIFIED
					? "RUNNING"
					: VerificationVerdict[result.verdict],
			startedAt: result.startedAt,
			...(result.finishedAt && { finishedAt: result.finishedAt }),
			...(rerun && {
				rerunOf: rerun.rerunOf,
				requestedBy: rerun.requestedBy,
				requestReason: rerun.reason,
			}),
			reasons: reasonsOf(result.reasons),
		})),
	};
}
