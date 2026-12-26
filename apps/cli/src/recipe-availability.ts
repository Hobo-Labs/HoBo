import type { SelectionCandidate } from "@hobo/manifest-profiles";
import type { RecipeTerms } from "@hobo/manifest-recipes";
import { CATALOG_GAPS, FIRST_PARTY_CANDIDATES } from "./first-party-catalog.js";

export interface RecipeUnavailableReason {
	readonly productDefinitionId: string;
	readonly providerId: string;
	readonly code:
		| "NO_REGISTERED_DRIVER"
		| "CONFORMANCE_FAILED"
		| "EVIDENCE_STALE";
	readonly detail: string;
}

type Problem = Pick<RecipeUnavailableReason, "code" | "detail">;

function evidenceProblem(
	{ evidenceExpiresAtMs, evidenceSignatureValid }: SelectionCandidate,
	nowMs: number,
): Problem | undefined {
	if (!evidenceSignatureValid)
		return {
			code: "EVIDENCE_STALE",
			detail: "the signature on the product's evidence is not valid",
		};
	if (evidenceExpiresAtMs === undefined)
		return {
			code: "EVIDENCE_STALE",
			detail: "no check of the provider's current pages is recorded",
		};
	if (evidenceExpiresAtMs <= nowMs)
		return {
			code: "EVIDENCE_STALE",
			detail: `the last recorded check of the provider's pages expired on ${new Date(evidenceExpiresAtMs).toISOString().slice(0, 10)}`,
		};
	return undefined;
}

function serverProblem(
	{ implementsProfiles }: SelectionCandidate,
	serverProfileId: string,
): Problem | undefined {
	return implementsProfiles.some(
		({ profileId, conformance }) =>
			profileId === serverProfileId && conformance === "pass",
	)
		? undefined
		: {
				code: "CONFORMANCE_FAILED",
				detail: "HoBo has not proven it on a live account",
			};
}

function productProblem(
	runnable: readonly SelectionCandidate[],
	productDefinitionId: string,
	providerId: string,
	nowMs: number,
	serverProfileId: string | undefined,
): Problem | undefined {
	const problems = runnable.map(
		(candidate) =>
			(serverProfileId === undefined
				? undefined
				: serverProblem(candidate, serverProfileId)) ??
			evidenceProblem(candidate, nowMs),
	);
	if (problems.includes(undefined)) return undefined;
	return (
		problems[0] ?? {
			code: "NO_REGISTERED_DRIVER",
			detail:
				CATALOG_GAPS.find((gap) => gap.providerId === providerId)?.detail ??
				`HoBo's catalog has no driver for ${productDefinitionId}`,
		}
	);
}

export function recipeUnavailableReasons(
	recipe: Pick<RecipeTerms, "yards" | "placements">,
	nowMs: number,
	catalog: readonly SelectionCandidate[] = FIRST_PARTY_CANDIDATES,
): readonly RecipeUnavailableReason[] {
	const reasons = new Map<string, RecipeUnavailableReason>();
	for (const {
		productDefinitionId,
		yardId,
		server,
		satisfiesProfileId,
	} of recipe.placements) {
		const providerId =
			recipe.yards.find((yard) => yard.yardId === yardId)?.providerId ??
			"unknown";
		const problem = productProblem(
			catalog.filter(
				(candidate) =>
					candidate.definitionId === productDefinitionId &&
					candidate.hasRegisteredDriver,
			),
			productDefinitionId,
			providerId,
			nowMs,
			server ? satisfiesProfileId : undefined,
		);
		if (problem !== undefined)
			reasons.set(productDefinitionId, {
				productDefinitionId,
				providerId,
				...problem,
			});
	}
	return [...reasons.values()].sort((left, right) =>
		left.productDefinitionId.localeCompare(right.productDefinitionId),
	);
}

const PROBLEMS = {
	NO_REGISTERED_DRIVER: "no driver for",
	CONFORMANCE_FAILED: "no qualified driver for",
	EVIDENCE_STALE: "no current evidence for",
} as const;

export function describeUnavailable(
	reasons: readonly RecipeUnavailableReason[],
): string {
	const products = new Map<string, Problem & { ids: string[] }>();
	for (const { code, detail, productDefinitionId } of reasons) {
		const key = `${code} ${detail}`;
		const group = products.get(key) ?? { code, detail, ids: [] };
		group.ids.push(productDefinitionId);
		products.set(key, group);
	}
	return [...products.values()]
		.map(
			({ code, detail, ids }) =>
				`${PROBLEMS[code]} ${ids.join(", ")} (${detail})`,
		)
		.join("; ");
}
