import { isDeepStrictEqual } from "node:util";
import type { Digest } from "@hobo/cd-core";
import { planIdentity, type ReviewedPlan } from "@hobo/cd-core/promotion";
import type { ReleaseStepPolicy } from "@hobo/cd-core/rollout";
import type { ReleaseHealthObservation } from "@hobo/cd-core/verification";
import type {
	CdController,
	ManagedRelease,
} from "./_generated/cue/controller/types.js";

function invalid(): never {
	throw new Error("Release assignments do not form a reviewable graph");
}
export function isCanaryRevision(provider: string, revision: string) {
	return provider === "cloudflare"
		? /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(
				revision,
			)
		: provider === "aws-lambda" && /^[a-zA-Z0-9-]{1,128}$/u.test(revision);
}
export function orderedReleaseInputs({ tenant, active, steps }: CdController) {
	if (active && steps) return invalid();
	const records = active ? [active] : steps;
	if (!records) return;
	const first = records[0] ?? invalid();
	const accepted = new Set<string>();
	const targets = new Map<Digest, ManagedRelease[]>();
	const scoped = new Map<string, string>();
	const refs = new Map<string, string>();
	for (const r of records) {
		const { target, credentialRef, stepId } = r;
		if (
			tenant !== r.tenant ||
			target.app !== first.target.app ||
			r.releaseId !== first.releaseId ||
			r.generation !== first.generation ||
			r.expiresAt !== first.expiresAt ||
			r.ceilingMinor !== first.ceilingMinor ||
			r.currency !== first.currency ||
			accepted.has(stepId) ||
			r.dependsOn?.some((key) => !accepted.has(key)) ||
			(r.originHold && r.originHold !== r.releaseId)
		)
			return invalid();
		const id = planIdentity(target);
		const prior = targets.get(id) ?? [];
		if (!prior.length && r.stateVersion.startsWith("receipt/"))
			return invalid();
		if (prior.length || r.canaryPercent !== undefined) {
			if (
				!["aws-lambda", "cloudflare"].includes(target.provider) ||
				prior.length >= 3 ||
				r.canaryPercent !== [5, 25, 100][prior.length]
			)
				return invalid();
			const last = prior.at(-1);
			if (!last && !isCanaryRevision(target.provider, r.stateVersion))
				return invalid();
			if (
				last &&
				(!r.dependsOn?.includes(last.stepId) ||
					r.stateVersion !== `receipt/${last.stepId}` ||
					(target.provider === "aws-lambda" &&
						r.costMinor !== last.costMinor) ||
					r.revision !== last.revision ||
					r.memberKey !== last.memberKey ||
					r.predecessorId !== last.predecessorId ||
					r.credentialRef !== last.credentialRef ||
					r.secretVersion !== last.secretVersion ||
					r.required === false ||
					last.required === false ||
					!isDeepStrictEqual(r.gate, last.gate) ||
					!isDeepStrictEqual(r.worker, last.worker) ||
					!isDeepStrictEqual(r.lambda, last.lambda))
			)
				return invalid();
		}
		if (
			["apple", "desktop", "google-play", "kubernetes", "aws-lambda"].includes(
				target.provider,
			)
		) {
			const scope =
				target.provider === "kubernetes"
					? JSON.stringify([target.provider, target.campId])
					: target.provider;
			if (scoped.has(scope) && scoped.get(scope) !== id) return invalid();
			scoped.set(scope, id);
		}
		if (refs.has(credentialRef) && refs.get(credentialRef) !== target.provider)
			return invalid();
		refs.set(credentialRef, target.provider);
		accepted.add(stepId);
		prior.push(r);
		targets.set(id, prior);
	}
	for (const lane of targets.values())
		if (lane[0]?.canaryPercent !== undefined && lane.length !== 3)
			return invalid();
	if (records.every((r) => r.required === false)) return invalid();
	return records;
}
export function releaseHealthSamples(
	input: ManagedRelease,
	step: ReviewedPlan["assignments"][number],
	policy: ReleaseStepPolicy,
	operationId: Digest,
): ReleaseHealthObservation[] {
	const { health, source, revision } = policy;
	const samples: ReleaseHealthObservation[] = [];
	const current = input.observation;
	if (
		current &&
		(current.operationId !== operationId ||
			current.revision !== revision ||
			(current.state && current.state !== "available"))
	)
		return samples;
	for (const o of [
		...(input.history ?? []),
		...(input.observation ? [input.observation] : []),
	]) {
		if (
			o.operationId !== operationId ||
			o.revision !== revision ||
			(o.state && o.state !== "available")
		)
			continue;
		const { observedAt, windowStart, windowEnd, numerator, denominator } = o;
		samples.push({
			tenant: input.tenant,
			targetId: step.targetId,
			stepId: step.stepId,
			revision,
			source,
			unit: health.kind === "probe" ? health.unit : "requests",
			evidence: health.kind === "probe" ? health.evidence : "serving",
			observedAt,
			windowStart,
			windowEnd,
			numerator,
			denominator,
			...(o.baseline ? { baseline: o.baseline } : undefined),
		});
	}
	return samples;
}
