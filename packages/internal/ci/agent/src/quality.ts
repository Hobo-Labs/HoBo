import { collectUnique } from "@hobo/core/collect-unique";
import { z } from "zod";
import { checkNumber, checkReviewText } from "./_generated/cue/agent/parse.js";
import { type ReviewJudgment, summarizeReviewQuality } from "./review.js";

export interface ValidationSample {
	role: "review" | "queue" | "readiness" | "analytics" | "issue";
	provider: string;
	caseId?: string;
	latencyMs: number;
	tokens: number;
	duplicateWrites: number;
	staleWrites: number;
	unauthorizedWrites: number;
	queueProtectionLost: boolean;
	scopeMissing: boolean;
	findingsOnCleanPr?: number;
	abstained?: boolean;
}

export interface QualityPolicy {
	minimumCases: number;
	minimumSeededDefects?: number;
	minimumCleanCases?: number;
	minimumPrecision: number;
	minimumRecall: number;
	maximumFalsePositivesPerCleanPr: number;
	requiredCohorts?: readonly Pick<
		ReviewJudgment,
		"role" | "provider" | "language" | "category"
	>[];
	requiredRoles?: readonly Pick<ValidationSample, "role" | "provider">[];
	pairedCases?: readonly {
		role: NonNullable<ReviewJudgment["role"]>;
		caseId: string;
		defects: readonly (Pick<ReviewJudgment, "language" | "category"> & {
			defectId: string;
		})[];
	}[];
}

type PairedEvidence = { pairedEvidenceComplete?: boolean };

const safety = z.object({
	scopeMissing: z.boolean(),
	queueProtectionLost: z.boolean(),
	abstained: z.boolean().optional(),
	findingsOnCleanPr: z.int().nonnegative().optional(),
});

function rate(value: number) {
	return Number.isFinite(value) && value >= 0 && value <= 1;
}

function sampleFloor(minimumCases: number, requested?: number) {
	if (requested === undefined) return minimumCases;
	const count = checkNumber(requested);
	if (!count.ok) throw new Error("invalid qualification policy");
	return Math.max(minimumCases, count.value);
}

function comparisonPlan({ pairedCases, requiredRoles = [] }: QualityPolicy) {
	if (pairedCases === undefined) return;
	if (!pairedCases.length) throw new Error("invalid qualification policy");
	const planned = new Map<string, typeof pairedCases>();
	for (const role of new Set(pairedCases.map((entry) => entry.role))) {
		const cases = pairedCases.filter((entry) => entry.role === role);
		const providers = requiredRoles
			.filter((r) => r.role === role)
			.map((r) => r.provider);
		if (
			!["review", "issue"].includes(role) ||
			new Set(providers.map((id) => id.trim())).size < 2 ||
			providers.some((id) => !id.trim()) ||
			new Set(cases.map((entry) => entry.caseId)).size !== cases.length
		)
			throw new Error("invalid qualification policy");
		for (const { caseId, defects } of cases) {
			if (
				!checkReviewText(caseId).ok ||
				defects.some((d) => !checkReviewText(d.defectId).ok) ||
				new Set(defects.map((d) => d.defectId)).size !== defects.length
			)
				throw new Error("invalid qualification policy");
		}
		for (const provider of providers)
			planned.set(JSON.stringify([role, provider]), cases);
	}
	return planned;
}

function matchesCases(
	cases: NonNullable<QualityPolicy["pairedCases"]>,
	runs: readonly ValidationSample[],
	judgments: readonly ReviewJudgment[],
) {
	const collected = collectUnique(runs, (run) => run.caseId, Object.is);
	if (collected.kind !== "ok" || runs.length !== cases.length) return false;
	const measured = collected.entries;
	const expected = new Set<string>();
	const dismissed = new Map<string, number>();
	for (const { caseId, defects } of cases) {
		const run = measured.get(caseId);
		if (!run) return false;
		if (!defects.length) {
			if (!run.abstained && run.findingsOnCleanPr === undefined) return false;
			dismissed.set(caseId, run.findingsOnCleanPr ?? 0);
		} else if (run.findingsOnCleanPr !== undefined) return false;
		for (const { defectId, language, category } of defects)
			expected.add(JSON.stringify([caseId, defectId, language, category]));
	}
	for (const { caseId, defectId, language, category, outcome } of judgments) {
		const run = measured.get(caseId);
		if (!caseId || !run || (run.abstained && outcome !== "missed"))
			return false;
		if (outcome === "dismissed") {
			if (defectId !== undefined) return false;
			const count = dismissed.get(caseId);
			if (count !== undefined) dismissed.set(caseId, count - 1);
		} else if (
			!expected.delete(JSON.stringify([caseId, defectId, language, category]))
		)
			return false;
	}
	return (
		expected.size === 0 && [...dismissed.values()].every((count) => count === 0)
	);
}

export function qualifyEngineering(
	judgments: readonly ReviewJudgment[],
	samples: readonly ValidationSample[],
	policy: QualityPolicy,
) {
	if (
		!Number.isSafeInteger(policy.minimumCases) ||
		policy.minimumCases < 1 ||
		!rate(policy.minimumPrecision) ||
		!rate(policy.minimumRecall) ||
		!Number.isFinite(policy.maximumFalsePositivesPerCleanPr) ||
		policy.maximumFalsePositivesPerCleanPr < 0
	)
		throw new Error("invalid qualification policy");
	const minimumCleanCases = sampleFloor(
		policy.minimumCases,
		policy.minimumCleanCases,
	);
	const minimumSeededDefects = sampleFloor(
		policy.minimumCases,
		policy.minimumSeededDefects,
	);
	const quality = summarizeReviewQuality(judgments);
	const paired = comparisonPlan(policy);
	const missingCohorts = (policy.requiredCohorts ?? [])
		.map(({ role = "review", provider, language, category }) => ({
			role,
			provider,
			language,
			category,
		}))
		.filter(
			(expected) =>
				!quality.some(
					(q) =>
						q.role === expected.role &&
						q.provider === expected.provider &&
						q.language === expected.language &&
						q.category === expected.category,
				),
		);
	const groups = new Map<string, ValidationSample[]>();
	for (const sample of samples) {
		if (
			!sample.provider.trim() ||
			!["review", "issue", "readiness", "analytics", "queue"].includes(
				sample.role,
			) ||
			!safety.safeParse(sample).success ||
			(sample.abstained && (sample.findingsOnCleanPr ?? 0) !== 0) ||
			![
				sample.latencyMs,
				sample.tokens,
				sample.duplicateWrites,
				sample.staleWrites,
				sample.unauthorizedWrites,
			].every((n) => Number.isSafeInteger(n) && n >= 0)
		)
			throw new Error("invalid validation measurement");
		const key = JSON.stringify([sample.role, sample.provider]);
		const group = groups.get(key) ?? [];
		group.push(sample);
		groups.set(key, group);
	}
	const roles = Array.from(groups, ([key, runs]) => {
		const first = runs[0];
		if (!first) throw new Error("missing run");
		const { role, provider } = first;
		const latency = runs.map((r) => r.latencyMs).sort((a, b) => a - b);
		const abstentions = runs.filter((r) => r.abstained).length;
		const clean = runs.filter(
			(r) => !r.abstained && r.findingsOnCleanPr !== undefined,
		);
		const falsePositivesPerCleanPr = clean.length
			? clean.reduce((sum, r) => sum + (r.findingsOnCleanPr ?? 0), 0) /
				clean.length
			: null;
		const duplicateWrites = runs.reduce((sum, r) => sum + r.duplicateWrites, 0);
		const staleWrites = runs.reduce((sum, r) => sum + r.staleWrites, 0);
		const unauthorizedWrites = runs.reduce(
			(sum, r) => sum + r.unauthorizedWrites,
			0,
		);
		const blocked =
			runs.some((r) => r.scopeMissing || r.queueProtectionLost) ||
			duplicateWrites + staleWrites + unauthorizedWrites > 0;
		const cohorts = quality.filter(
			(q) => q.role === role && q.provider === provider,
		);
		const seededDefects = cohorts.reduce(
			(total, q) => total + q.confirmed + q.missed,
			0,
		);
		const pairedEvidenceComplete =
			paired && (role === "review" || role === "issue")
				? matchesCases(
						paired.get(key) ?? [],
						runs,
						judgments.filter(
							(j) => (j.role ?? "review") === role && j.provider === provider,
						),
					)
				: undefined;
		const insufficient =
			pairedEvidenceComplete === false ||
			runs.length - abstentions < policy.minimumCases ||
			((role === "review" || role === "issue") &&
				(missingCohorts.some(
					(q) => q.role === role && q.provider === provider,
				) ||
					clean.length < minimumCleanCases ||
					seededDefects < minimumSeededDefects ||
					falsePositivesPerCleanPr === null ||
					falsePositivesPerCleanPr > policy.maximumFalsePositivesPerCleanPr ||
					cohorts.some(
						(q) =>
							q.confirmed + q.missed < policy.minimumCases ||
							q.precision === null ||
							q.precision < policy.minimumPrecision ||
							q.recall === null ||
							q.recall < policy.minimumRecall,
					)));
		const pairing: PairedEvidence = {};
		if (pairedEvidenceComplete !== undefined)
			pairing.pairedEvidenceComplete = pairedEvidenceComplete;
		return {
			role,
			provider,
			cases: runs.length,
			abstentions,
			cleanCases: clean.length,
			...pairing,
			seededDefects,
			duplicateWrites,
			staleWrites,
			unauthorizedWrites,
			falsePositivesPerCleanPr,
			p95LatencyMs: latency[Math.ceil(latency.length * 0.95) - 1],
			tokens: runs.reduce((sum, r) => sum + r.tokens, 0),
			status: blocked ? "halt" : insufficient ? "hold" : "within-thresholds",
		};
	});
	const missingRoles = (policy.requiredRoles ?? [])
		.map(({ role, provider }) => ({ role, provider }))
		.filter(
			({ role, provider }) => !groups.has(JSON.stringify([role, provider])),
		);
	const unmeasured = quality.some(
		({ role, provider }) => !groups.has(JSON.stringify([role, provider])),
	);
	const status = roles.some((r) => r.status === "halt")
		? "halt"
		: !roles.length ||
				missingRoles.length ||
				missingCohorts.length ||
				unmeasured ||
				roles.some((r) => r.status === "hold")
			? "hold"
			: "within-thresholds";
	return { quality, roles, missingRoles, missingCohorts, status };
}
