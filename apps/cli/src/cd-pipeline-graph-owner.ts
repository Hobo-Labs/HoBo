import type { HoboCli } from "@hobo/commands";
import {
	type CdDeliveryActor,
	type CdPipelineGraphContext,
	type CdPipelineGraphReader,
	checkPipelineGraph,
	type DeliveryRequest,
} from "@hobo/mcp";
import { z } from "zod";

const envelope = z.object({
	ok: z.boolean(),
	code: z.string(),
	message: z.string().nullish(),
	data: z
		.object({
			pipeline: z.unknown(),
			nodes: z.unknown(),
			proposals: z.unknown(),
			proposal: z.object({ proposal: z.object({ proposalId: z.string() }) }),
			buildId: z.string(),
			verificationId: z.string(),
			promotion: z.object({ promotionId: z.string() }),
		})
		.partial()
		.nullish(),
});

function isLocalOwner({
	principal,
}: Pick<CdPipelineGraphContext, "principal">): boolean {
	return principal.kind === "user" && principal.delegatedBy === undefined;
}

export function createOwnerPipelineGraphReader(
	cli: Pick<HoboCli, "run">,
	local: Readonly<{ cwd: string; tenant: string }>,
): CdPipelineGraphReader {
	return async (context) => {
		if (!isLocalOwner(context) || context.tenant !== local.tenant) return;
		const run = await cli.run(
			["cd", "--json", "pipeline", "graph", context.pipeline],
			{ cwd: local.cwd },
		);
		const result = envelope.parse(JSON.parse(run.stdout));
		if (result.code === "cd-not-found") return;
		const graph = checkPipelineGraph({
			pipeline: result.data?.pipeline,
			nodes: result.data?.nodes,
			proposals: result.data?.proposals,
		});
		if (!result.ok || !graph.ok) throw new Error("No promotion graph");
		return graph.value;
	};
}

function argvOf(request: DeliveryRequest): string[] {
	const options = (entries: Readonly<Record<string, string | undefined>>) =>
		Object.entries(entries).flatMap(([flag, value]) =>
			value === undefined ? [] : [`--${flag}=${value}`],
		);
	switch (request.verb) {
		case "promote-origin":
			return [
				"promote",
				"origin",
				request.origin,
				...options({
					pipeline: request.pipeline,
					node: request.node,
					"idempotency-key": request.idempotencyKey,
				}),
			];
		case "rollback":
			return [
				"rollback",
				...options({
					camp: request.campId,
					to: request.toSetId,
					reason: request.reason,
					"idempotency-key": request.idempotencyKey,
				}),
			];
		case "retry-verification":
			return [
				"verify",
				"rerun",
				request.id,
				...options({
					reason: request.reason,
					"idempotency-key": request.idempotencyKey,
				}),
			];
		default:
			return [request.verb, request.id, ...options({ reason: request.reason })];
	}
}

const PROPOSED: ReadonlySet<string> = new Set([
	"HOBO_CD_ACTION_PROPOSED",
	"HOBO_CD_PROMOTION_PROPOSED",
]);

export function createOwnerDeliveryActor(
	cli: Pick<HoboCli, "run">,
	local: Readonly<{ cwd: string; tenant: string }>,
): CdDeliveryActor {
	return async (context) => {
		if (
			!isLocalOwner(context) ||
			context.tenant !== local.tenant ||
			!context.admitsEveryApp
		)
			return;
		const { request } = context;
		const run = await cli.run(["cd", "--json", ...argvOf(request)], {
			cwd: local.cwd,
		});
		const { ok, code, message, data } = envelope.parse(JSON.parse(run.stdout));
		if (!ok) return { ok, code, message: message ?? code };
		const id =
			data?.proposal?.proposal.proposalId ??
			data?.promotion?.promotionId ??
			data?.verificationId ??
			data?.buildId;
		if (id === undefined) throw new Error("No delivery receipt");
		return {
			ok,
			receipt: {
				status: PROPOSED.has(code) ? "proposed" : "applied",
				verb: request.verb,
				id,
			},
		};
	};
}
