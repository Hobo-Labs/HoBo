import { compareCodeUnits } from "@hobo/core/order";
import { providerEvidenceExpiresAtMs } from "@hobo/manifest-profiles";
import {
	type InapplicableCheckFacts,
	inapplicableCheckRefusal,
	type SelectionCandidate,
} from "@hobo/manifest-request";

import type { TrustReason } from "./evaluate.js";
import type { TrustEvidence } from "./evidence.js";
import type { TrustRequirement } from "./requirement.js";

export type TrustProduct = InapplicableCheckFacts &
	Pick<SelectionCandidate, "definitionId" | "inapplicableChecks">;

const HOUR_MS = 60 * 60 * 1000;

export const DOCUMENTED_LIFETIME_TOLERANCE_MS = 10 * 60 * 1000;

const failed = (detail: string): TrustReason => ({
	code: "CONFORMANCE_FAILED",
	detail,
});
const stale = (detail: string): TrustReason => ({
	code: "EVIDENCE_STALE",
	detail,
});

export function inapplicabilityReasons(
	evidence: TrustEvidence,
	product: TrustProduct | undefined,
	requirement: TrustRequirement,
	nowMs: number,
): readonly TrustReason[] {
	const recorded = new Map<string, string>(
		Object.entries(evidence.inapplicableChecks ?? {}),
	);
	if (product === undefined) {
		return [...recorded.keys()].map((check) =>
			failed(
				`check ${check} is recorded as inapplicable, but no product definition was given to confirm it`,
			),
		);
	}
	if (product.definitionId !== evidence.productDefinitionId) {
		return [
			failed(
				`evidence describes ${evidence.productDefinitionId}, not ${product.definitionId}`,
			),
		];
	}

	const declared = new Map<string, string>(
		Object.entries(product.inapplicableChecks ?? {}),
	);
	const reasons: TrustReason[] = [];
	for (const check of new Set([...recorded.keys(), ...declared.keys()])) {
		const reason = declared.get(check);
		if (reason === undefined) {
			reasons.push(
				failed(
					`check ${check} is recorded as inapplicable, but the product definition says it applies`,
				),
			);
			continue;
		}
		const refusal = inapplicableCheckRefusal(product, check, reason);
		if (refusal !== undefined) {
			reasons.push(failed(refusal));
		} else if (recorded.get(check) !== reason) {
			reasons.push(
				failed(
					`the product definition says check ${check} is inapplicable (${reason}), but the evidence does not record that`,
				),
			);
		}
	}
	return [
		...reasons,
		...documentedLifetimeReasons(evidence, product, requirement, nowMs),
	].sort((a, b) => compareCodeUnits(a.detail, b.detail));
}

function documentedLifetimeReasons(
	evidence: TrustEvidence,
	product: TrustProduct,
	requirement: TrustRequirement,
	nowMs: number,
): readonly TrustReason[] {
	const lifetime = evidence.documentedLifetime;
	if (lifetime === undefined) return [];
	const reasons: TrustReason[] = [];

	const checkedOn = lifetime.checkedAt.slice(0, 10);
	const checkExpiresAtMs = documentationExpiry(checkedOn);
	if (checkExpiresAtMs === undefined || Date.parse(checkedOn) > nowMs) {
		reasons.push(
			stale(`the documented lifetime has no usable check date (${checkedOn})`),
		);
	} else if (checkExpiresAtMs <= nowMs) {
		reasons.push(
			stale(
				`the documented lifetime was last checked on ${checkedOn}; that check has expired`,
			),
		);
	}

	const declaredWindowMs =
		Number(product.structuredCapabilities.claimDeadlineHours) * HOUR_MS;
	if (lifetime.windowMs !== declaredWindowMs) {
		reasons.push(
			failed(
				`the documented lifetime is ${lifetime.windowMs}ms, but the product definition declares ${declaredWindowMs}ms`,
			),
		);
	}
	if (
		lifetime.goneAtMs >
		lifetime.createdAtMs + declaredWindowMs + DOCUMENTED_LIFETIME_TOLERANCE_MS
	) {
		reasons.push(
			failed(
				`the resource was not observed gone within ${DOCUMENTED_LIFETIME_TOLERANCE_MS}ms of its documented lifetime`,
			),
		);
	}
	if (
		lifetime.goneAtMs > nowMs ||
		nowMs - lifetime.goneAtMs > requirement.maximumEvidenceAgeMs
	) {
		reasons.push(
			stale(
				`the documented lifetime was observed at ${lifetime.goneAtMs}, outside the accepted evidence age`,
			),
		);
	}
	return reasons;
}

function documentationExpiry(checkedOn: string): number | undefined {
	try {
		return providerEvidenceExpiresAtMs(checkedOn);
	} catch {
		return undefined;
	}
}
