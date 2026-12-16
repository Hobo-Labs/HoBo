import { type ReviewJudgment, summarizeReviewQuality } from "./review.js";

export interface ValidationSample {
	role: "review" | "queue" | "readiness" | "analytics" | "issue";
	provider: string;
	latencyMs: number;
	tokens: number;
	duplicateWrites: number;
	staleWrites: number;
	unauthorizedWrites: number;
	queueProtectionLost: boolean;
	scopeMissing: boolean;
	findingsOnCleanPr?: number;
}

export interface QualityPolicy {
	minimumCases: number;
	minimumPrecision: number;
	minimumRecall: number;
	maximumFalsePositivesPerCleanPr: number;
}

function rate(value: number) {
	return Number.isFinite(value) && value >= 0 && value <= 1;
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
	const quality = summarizeReviewQuality(judgments);
	const groups = new Map<string, ValidationSample[]>();
	for (const sample of samples) {
		if (
			![
				sample.latencyMs,
				sample.tokens,
				sample.duplicateWrites,
				sample.staleWrites,
				sample.unauthorizedWrites,
				sample.findingsOnCleanPr ?? 0,
			].every((n) => Number.isSafeInteger(n) && n >= 0)
		)
			throw new Error("invalid validation measurement");
		const key = JSON.stringify([sample.role, sample.provider]);
		const group = groups.get(key) ?? [];
		group.push(sample);
		groups.set(key, group);
	}
	const roles = Array.from(groups.values(), (runs) => {
		const first = runs[0];
		if (!first) throw new Error("missing run");
		const { role, provider } = first;
		const latency = runs.map((r) => r.latencyMs).sort((a, b) => a - b);
		const clean = runs.filter((r) => r.findingsOnCleanPr !== undefined);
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
		const cohorts = quality.filter((q) => q.provider === provider);
		const insufficient =
			runs.length < policy.minimumCases ||
			(role === "review" &&
				(clean.length < policy.minimumCases ||
					falsePositivesPerCleanPr === null ||
					falsePositivesPerCleanPr > policy.maximumFalsePositivesPerCleanPr ||
					!cohorts.length ||
					cohorts.some(
						(q) =>
							q.confirmed + q.missed < policy.minimumCases ||
							q.precision === null ||
							q.precision < policy.minimumPrecision ||
							q.recall === null ||
							q.recall < policy.minimumRecall,
					)));
		return {
			role,
			provider,
			cases: runs.length,
			duplicateWrites,
			staleWrites,
			unauthorizedWrites,
			falsePositivesPerCleanPr,
			p95LatencyMs: latency[Math.ceil(latency.length * 0.95) - 1],
			tokens: runs.reduce((sum, r) => sum + r.tokens, 0),
			status: blocked ? "halt" : insufficient ? "hold" : "within-thresholds",
		};
	});
	return { quality, roles };
}
