import {
	compareDecimal,
	isQuoteVector,
	type Money,
	QuoteEngine,
	type QuoteScenario,
	type QuoteVector,
} from "@hobo/pricing";
import type { DispatchCategory } from "./dispatcher.js";
import { type RankingEvidence, rankingEvidence } from "./quote-evidence.js";

// public-contract: consumers pin the quote-based dispatch wire schema by this id.
export const QUOTED_DISPATCH_SCHEMA = "hobo.dispatcher/quote";
// public-contract: this boundary ranks candidates by incremental billed cost only.
export const QUOTED_DISPATCH_OBJECTIVE = "min-incremental-billed" as const;

export type DispatchCostQuote = Omit<QuoteVector, "allocatedEffective">;

export interface QuotedDispatchCandidate {
	providerId: string;
	scenario: QuoteScenario;
}

export interface QuotedDispatchRequest {
	dispatchId: string;
	category: DispatchCategory;
	objective?: typeof QUOTED_DISPATCH_OBJECTIVE;
	candidates: readonly QuotedDispatchCandidate[];
}

export interface QuotedDispatchRejection {
	providerId: string;
	code: string;
	reason: string;
}

export interface QuotedDispatchRanking {
	providerId: string;
	rank: number;
	incrementalBilled: Money;
	quote: DispatchCostQuote;
}

export type QuotedDispatchDecision =
	| {
			ok: true;
			schema: typeof QUOTED_DISPATCH_SCHEMA;
			objective: typeof QUOTED_DISPATCH_OBJECTIVE;
			selectedProvider: string;
			ranking: QuotedDispatchRanking[];
			rejectedCandidates: QuotedDispatchRejection[];
			dispatchEvent: {
				type: "dispatch.Decided";
				data: {
					dispatchId: string;
					category: DispatchCategory;
					schema: typeof QUOTED_DISPATCH_SCHEMA;
					objective: typeof QUOTED_DISPATCH_OBJECTIVE;
					selectedProvider: string;
					ranking: QuotedDispatchRanking[];
					rejectedCandidates: QuotedDispatchRejection[];
				};
			};
	  }
	| {
			ok: false;
			schema: typeof QUOTED_DISPATCH_SCHEMA;
			objective: typeof QUOTED_DISPATCH_OBJECTIVE;
			reason: string;
			ranking: [];
			rejectedCandidates: QuotedDispatchRejection[];
	  };

function withoutAllocatedEffective(quote: QuoteVector): DispatchCostQuote {
	const { allocatedEffective: _advisory, ...dispatchQuote } = quote;
	return dispatchQuote;
}

function reject(
	candidate: QuotedDispatchCandidate,
	code: string,
	reason: string,
): QuotedDispatchRejection {
	return { providerId: candidate.providerId, code, reason };
}

export function decideQuotedDispatch(
	request: QuotedDispatchRequest,
): QuotedDispatchDecision {
	if (
		request.objective !== undefined &&
		request.objective !== QUOTED_DISPATCH_OBJECTIVE
	) {
		throw new TypeError("objective must be min-incremental-billed");
	}
	if (request.dispatchId.length === 0) {
		throw new TypeError("dispatchId must be a non-empty string");
	}
	const objective = QUOTED_DISPATCH_OBJECTIVE;
	const candidates = request.candidates;
	if (
		new Set(candidates.map((candidate) => candidate.providerId)).size !==
		candidates.length
	) {
		throw new TypeError("candidate providerId values must be unique");
	}
	if (candidates.some((candidate) => candidate.providerId.length === 0)) {
		throw new TypeError("candidate providerId must be a non-empty string");
	}

	const rejectedCandidates: QuotedDispatchRejection[] = [];
	const priced: (RankingEvidence & {
		candidate: QuotedDispatchCandidate;
		quote: QuoteVector;
	})[] = [];
	for (const candidate of candidates) {
		const result = QuoteEngine.quote(candidate.scenario);
		if (!isQuoteVector(result)) {
			rejectedCandidates.push(reject(candidate, result.code, result.message));
			continue;
		}
		const evidence = rankingEvidence(result, candidate.scenario);
		if (evidence === undefined) {
			rejectedCandidates.push(
				reject(
					candidate,
					"INCOMPLETE_FINANCIAL_STATE",
					"quote lacks complete financial evidence for automatic dispatch",
				),
			);
			continue;
		}
		priced.push({
			candidate,
			quote: result,
			...evidence,
		});
	}

	const currencies = new Set(
		priced.map((entry) => entry.incrementalBilled.currency),
	);
	const windows = new Set(
		priced.map(({ candidate: { scenario }, tenantId }) =>
			JSON.stringify([
				scenario.action,
				Date.parse(scenario.at),
				Date.parse(scenario.horizon),
				tenantId,
			]),
		),
	);
	const comparisonFailure =
		currencies.size > 1
			? {
					code: "CROSS_CURRENCY",
					reason: "candidate quote currencies cannot be compared",
				}
			: windows.size > 1
				? {
						code: "INCOMPARABLE_SCENARIOS",
						reason:
							"candidate quotes must share a tenant, action and time window",
					}
				: undefined;
	if (comparisonFailure) {
		for (const entry of priced)
			rejectedCandidates.push(
				reject(
					entry.candidate,
					comparisonFailure.code,
					comparisonFailure.reason,
				),
			);
	}
	const comparable = comparisonFailure ? [] : priced;
	comparable.sort((left, right) => {
		const billedCompare = compareDecimal(
			left.billedDecimal,
			right.billedDecimal,
		);
		if (billedCompare !== 0) return billedCompare;
		const wasteCompare = compareDecimal(left.wasteTotal, right.wasteTotal);
		if (wasteCompare !== 0) return wasteCompare;
		if (left.earliestExpiry !== right.earliestExpiry)
			return left.earliestExpiry - right.earliestExpiry;
		return left.candidate.providerId.localeCompare(right.candidate.providerId);
	});
	const ranking = comparable.map((entry, index) => ({
		providerId: entry.candidate.providerId,
		rank: index + 1,
		incrementalBilled: entry.incrementalBilled,
		quote: withoutAllocatedEffective(entry.quote),
	}));
	rejectedCandidates.sort((left, right) =>
		left.providerId.localeCompare(right.providerId),
	);
	const winner = ranking[0];
	if (winner === undefined) {
		return {
			ok: false,
			schema: QUOTED_DISPATCH_SCHEMA,
			objective,
			reason:
				comparisonFailure?.reason ??
				(candidates.length === 0
					? "no dispatch candidates"
					: "no completely priced dispatch candidates"),
			ranking: [],
			rejectedCandidates,
		};
	}
	return {
		ok: true,
		schema: QUOTED_DISPATCH_SCHEMA,
		objective,
		selectedProvider: winner.providerId,
		ranking,
		rejectedCandidates,
		dispatchEvent: {
			type: "dispatch.Decided",
			data: {
				dispatchId: request.dispatchId,
				category: request.category,
				schema: QUOTED_DISPATCH_SCHEMA,
				objective,
				selectedProvider: winner.providerId,
				ranking,
				rejectedCandidates,
			},
		},
	};
}
