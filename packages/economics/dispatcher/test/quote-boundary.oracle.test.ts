import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { vi } from "vitest";

vi.mock("@hobo/economics-pricing", async (loadOriginal) => {
	const actual = await loadOriginal<typeof import("@hobo/economics-pricing")>();
	return {
		...actual,
		QuoteEngine: {
			quote: (scenario: import("@hobo/economics-pricing").QuoteScenario) => {
				const result = actual.QuoteEngine.quote(scenario);
				if (
					scenario.candidate[0]?.attributes.oracleBoundary !== "corrupt" ||
					!actual.isQuoteVector(result)
				)
					return result;
				const altered = structuredClone(result);
				if (altered.eligibility) altered.eligibility.eligible = false;
				return altered;
			},
		},
	};
});

import { decideQuotedDispatch } from "../src/quoted-dispatch.js";
import { dispatchQuoteScenario } from "./quoted-dispatch-fixtures.js";

const law = "dispatch-requires-ranking-evidence";
oracleProperty({
	id: law,
	owns: ["src/quoted-dispatch.ts#decideQuotedDispatch"],
	law: {
		statement:
			"A pricing response is not executable unless it contains affirmative eligibility and complete comparable financial evidence; corrupted quote data cannot select a provider.",
		authority:
			"packages/economics/dispatcher/src/quote-evidence.ts and the quoted dispatch public contract",
		limits:
			"One real rated USD workload. The dependency boundary corrupts only the returned eligibility after real rating succeeds.",
	},
	histories: [{ corrupt: false }, { corrupt: true }],
	model: ({ corrupt }) =>
		corrupt
			? {
					selected: null,
					code: "INCOMPLETE_FINANCIAL_STATE",
					reason: "quote has incomplete or incomparable financial evidence",
				}
			: { selected: "a", code: null, reason: null },
	driver: ({ corrupt }, observe) => {
		const scenario = dispatchQuoteScenario("a", "0.1");
		const candidate = scenario.candidate[0];
		if (!candidate) throw new Error("missing candidate");
		candidate.attributes.oracleBoundary = corrupt ? "corrupt" : "valid";
		try {
			const decision = decideQuotedDispatch({
				dispatchId: "boundary",
				category: "runner",
				candidates: [{ providerId: "a", scenario }],
			});
			observe("decision", {
				selected: decision.ok ? decision.selectedProvider : null,
				code: decision.rejectedCandidates[0]?.code ?? null,
				reason: decision.rejectedCandidates[0]?.reason ?? null,
			});
		} catch (error) {
			observe("decision", { error: String(error) });
		}
	},
	check: (_, trace, expected) =>
		differs("decision", law, trace[0]?.value, expected) ?? pass,
});
