import { isDeepStrictEqual } from "node:util";
import { create } from "@bufbuild/protobuf";
import { ReasonRecordSchema } from "../../_generated/cd_pb.js";
import { parseDigest } from "../../artifacts/digest.js";
import { createReleaseAuthority } from "../../authz/release.js";

import { isJsonObject, isJsonString } from "../../freight/json.js";
import type { CdContext } from "../../ports.js";
import type { ReviewedPlan } from "../../promotion/release-plan.js";
import type { ReleaseProposalReads } from "../../service/release-proposal.js";
import type { DeliveryHost, ReviewedDeliveryPorts } from "./contracts.js";
import { type Current, same, select, unavailable } from "./review.js";
export function deny(code: string) {
	return {
		ok: false as const,
		reasons: [
			create(ReasonRecordSchema, {
				code,
				message: "Release authority requirements were not satisfied",
				remediation:
					"Review the current release, destination and approval evidence",
			}),
		],
	};
}
export const reviewStream = (p: ReviewedPlan) =>
	`cd-release-controller-${p.planDigest}`;
export async function reviewed(runtime: DeliveryHost, p: ReviewedPlan) {
	let version = 0;
	let proposer: CdContext["principal"] | undefined;
	let decision: "approved" | "rejected" | undefined;
	for await (const event of runtime.store.read(reviewStream(p))) {
		if (
			event.tenant !== p.tenant ||
			event.v !== 1 ||
			event.seq !== ++version ||
			!isJsonObject(event.data) ||
			event.data.planDigest !== p.planDigest ||
			event.data.releaseId !== p.releaseId ||
			!isDeepStrictEqual(event.data.plan, p) ||
			!isJsonString(event.data.operationId) ||
			!parseDigest(event.data.operationId) ||
			!isJsonString(event.data.requestDigest) ||
			!parseDigest(event.data.requestDigest)
		)
			return unavailable();
		if (version === 1 && event.type === "release.PlanProposed")
			proposer = event.actor;
		else if (version === 2 && event.type === "release.PlanApproved")
			decision = "approved";
		else if (version === 2 && event.type === "release.PlanRejected")
			decision = "rejected";
		else return unavailable();
	}
	return { version, proposer, decision };
}

export function currentEvidence(
	current: Current,
): ReleaseProposalReads["evidence"] {
	return async (plan, step, ctx) => {
		const r = select(same(await current(ctx), plan), step.stepId);
		if (!isDeepStrictEqual(step, r.step)) return unavailable();
		return {
			trusted: true,
			compatible: true,
			buildRequired: false,
			expiresAt: r.plan.expiresAt,
		};
	};
}
export function deliveryGrants(read: ReviewedDeliveryPorts["granted"]) {
	return async (
		tenant: string,
		app: string,
		actor: CdContext["principal"],
		action: string,
		now: number,
	) => {
		if (actor.kind !== "user" || actor.delegatedBy) return false;
		const role =
			action === "propose"
				? "proposal-agent"
				: action === "approve"
					? "approver"
					: action === "execute"
						? "executor"
						: action === "recover"
							? "incident-operator"
							: undefined;
		return !!role && read(tenant, app, actor, role, now);
	};
}
export function controllerAuthority(
	runtime: DeliveryHost,
	granted: ReturnType<typeof deliveryGrants>,
	current: Current,
) {
	return createReleaseAuthority({
		...runtime.cd.scope.base,
		authorizer: runtime.cd.authorizer,
		async role(principal, scope) {
			if (
				await granted(
					scope.tenant,
					scope.app,
					principal,
					scope.action,
					runtime.ctx.now(),
				)
			)
				return scope.action === "propose" ? "proposal-only" : "operator";
			return;
		},
		async refresh(plan, ctx) {
			return same(await current(ctx), plan).inspect;
		},
		evidence: currentEvidence(current),
	});
}
