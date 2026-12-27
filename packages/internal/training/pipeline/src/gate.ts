import type { JsonValue } from "@bufbuild/protobuf";
import { create, fromJson } from "@bufbuild/protobuf";
import { CoreParseError, diagnosticJson } from "@hobo/core";
import {
	type EvalResult,
	EvalResultSchema,
	type PromotionDecision,
	PromotionDecisionSchema,
	PromotionOutcome,
	type PromotionThresholds,
	PromotionThresholdsSchema,
} from "./_generated/promotion_decision_pb.js";
import { isJsonArray, isJsonObject } from "./json.js";

export type {
	ChampionChallenger,
	EvalResult,
	LensFlags,
	PromotionDecision,
	PromotionThresholds,
} from "./_generated/promotion_decision_pb.js";
export { PromotionOutcome } from "./_generated/promotion_decision_pb.js";

export class PromotionGateParseError extends CoreParseError {
	constructor(
		path: string,
		expected: string,
		received: JsonValue | undefined,
		message?: string,
	) {
		super("HOBO_TRAINING_PROMOTION_PARSE", path, expected, received, message);
		this.name = "PromotionGateParseError";
	}
}

function fail<T>(path: string, expected: string, received: T): never {
	throw new PromotionGateParseError(path, expected, diagnosticJson(received));
}

function nonEmpty(value: string, path: string): string {
	if (value.trim().length === 0) fail(path, "non-empty string", value);
	return value;
}

function unitInterval(value: number, path: string): number {
	if (!Number.isFinite(value) || value < 0 || value > 1) {
		fail(path, "number in [0, 1]", value);
	}
	return value;
}

function fromJsonOrFail<T>(
	schema: Parameters<typeof fromJson>[0],
	value: JsonValue | undefined,
	path: string,
): T {
	try {
		return fromJson(schema, value as JsonValue) as T;
	} catch (error) {
		fail(path, schema.typeName, error instanceof Error ? error.message : error);
	}
}

function freeze<T>(value: T): T {
	if (isJsonObject(value) || isJsonArray(value)) {
		for (const nested of Object.values(value)) freeze(nested);
		Object.freeze(value);
	}
	return value;
}

export function parseEvalResult(value: JsonValue | undefined): EvalResult {
	const result = fromJsonOrFail<EvalResult>(
		EvalResultSchema,
		value,
		"evalResult",
	);
	nonEmpty(result.rubricRef, "evalResult.rubricRef");
	nonEmpty(result.source, "evalResult.source");
	for (const [metric, score] of Object.entries(result.scores)) {
		unitInterval(score, `evalResult.scores.${metric}`);
	}
	for (const [metric, count] of Object.entries(result.metricSampleCounts)) {
		const path = `evalResult.metricSampleCounts.${metric}`;
		if (!Object.hasOwn(result.scores, metric)) {
			fail(path, "count for a scored metric", count);
		}
		if (count > result.sampleCount) {
			fail(path, `count at most sampleCount ${result.sampleCount}`, count);
		}
	}
	return freeze(result);
}

export function parsePromotionThresholds(
	value: JsonValue | undefined,
): PromotionThresholds {
	const thresholds = fromJsonOrFail<PromotionThresholds>(
		PromotionThresholdsSchema,
		value,
		"promotionThresholds",
	);
	for (const [metric, floor] of Object.entries(thresholds.metricFloors)) {
		unitInterval(floor, `promotionThresholds.metricFloors.${metric}`);
	}
	return freeze(thresholds);
}

export interface PromotionGateInput {
	readonly candidateId: string;
	readonly conformance: boolean;
	readonly policy: boolean;
	readonly evalResult: EvalResult;
	readonly thresholds: PromotionThresholds;
	readonly championId?: string;
}

export function evaluatePromotionGate(
	input: PromotionGateInput,
): PromotionDecision {
	nonEmpty(input.candidateId, "candidateId");
	const failures: string[] = [];

	if (!input.conformance) {
		failures.push("conformance: hard contract not green");
	}

	if (input.evalResult.sampleCount < input.thresholds.minSamples) {
		failures.push(
			`eval: ${input.evalResult.sampleCount} samples below min ${input.thresholds.minSamples}`,
		);
	}
	for (const [metric, floor] of Object.entries(input.thresholds.metricFloors)) {
		const scores = input.evalResult.scores;
		const score = Object.hasOwn(scores, metric) ? scores[metric] : undefined;
		if (score === undefined) {
			failures.push(`eval: metric ${metric} missing from eval result`);
		} else if (!Number.isFinite(score)) {
			failures.push(`eval: metric ${metric} score ${score} is not finite`);
		} else if (score < floor) {
			failures.push(`eval: ${metric} ${score} below floor ${floor}`);
		}
		const counts = input.evalResult.metricSampleCounts;
		const coverage =
			(Object.hasOwn(counts, metric) ? counts[metric] : undefined) ??
			input.evalResult.sampleCount;
		if (
			score !== undefined &&
			coverage < input.evalResult.sampleCount &&
			coverage < input.thresholds.minSamples
		) {
			failures.push(
				`eval: metric ${metric} scored on ${coverage} samples below min ${input.thresholds.minSamples}`,
			);
		}
	}

	if (!input.policy) {
		failures.push("policy: promotion not allowed by policy");
	}

	const evalPassed = !failures.some((failure) => failure.startsWith("eval:"));
	const promoted = failures.length === 0;

	return freeze(
		create(PromotionDecisionSchema, {
			candidateId: input.candidateId,
			outcome: promoted ? PromotionOutcome.PROMOTE : PromotionOutcome.REFUSE,
			passed: {
				conformance: input.conformance,
				eval: evalPassed,
				policy: input.policy,
			},
			failures,
			championChallenger: {
				championId: input.championId ?? "",
				challengerId: input.candidateId,
			},
		}),
	);
}
