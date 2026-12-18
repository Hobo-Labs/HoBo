import { compareCodeUnits } from "@hobo/core/order";
import { assertTotalOrder, fc } from "@hobo/core/order-laws";
import { test } from "vitest";
import {
	compareDecisionVector,
	compareRankedCandidates,
} from "../src/dispatcher.js";

const score = fc.oneof(
	fc.constantFrom(0, 1, Number.MAX_SAFE_INTEGER, -3),
	fc.double({ noNaN: true, noDefaultInfinity: true }),
);
const decisionVector = fc.array(score, { minLength: 7, maxLength: 7 });
const identifier = fc.constantFrom("a", "b", "z", "ä", "Z");

const rankedCandidate = fc
	.record({
		decisionVector,
		providerId: identifier,
		definitionId: identifier,
	})
	.map(({ decisionVector, providerId, definitionId }) => ({
		decisionVector,
		rankVector: [...decisionVector, providerId, definitionId],
	}));

function sameEntries(
	left: readonly (number | string)[],
	right: readonly (number | string)[],
): boolean {
	return (
		left.length === right.length &&
		left.every((value, index) => value === right[index])
	);
}

test("compareRankedCandidates is a total order on the rank vector", () => {
	assertTotalOrder(
		(left, right) => compareRankedCandidates(left, right, compareCodeUnits),
		rankedCandidate,
		{ equals: (left, right) => sameEntries(left.rankVector, right.rankVector) },
	);
});

test("compareDecisionVector is a total order on the decision vector", () => {
	assertTotalOrder(
		compareDecisionVector,
		decisionVector.map((vector) => ({ decisionVector: vector })),
		{
			equals: (left, right) =>
				sameEntries(left.decisionVector, right.decisionVector),
		},
	);
});
