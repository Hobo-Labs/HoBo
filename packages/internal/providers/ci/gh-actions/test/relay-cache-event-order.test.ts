import { compareInstants, parseInstant } from "@hobo/core/order";
import { assertTotalOrder, fc } from "@hobo/core/order-laws";
import { describe, expect, it } from "vitest";
import {
	compareJournalPositions,
	type JournalPosition,
} from "../src/relay-cache/event-order.js";

const position: fc.Arbitrary<JournalPosition> = fc.record({
	at: fc.constantFrom(
		"2026-01-01T00:00:00Z",
		"2026-01-01T00:00:00.000Z",
		"2026-01-01T00:00:00.5Z",
		"2026-01-01T00:30:00+01:00",
	),
	seq: fc.integer({ min: 0, max: 3 }),
});

describe("compareJournalPositions", () => {
	it("is a total order on event instant and sequence", () => {
		assertTotalOrder(compareJournalPositions, position, {
			equals: (left, right) =>
				left.seq === right.seq &&
				compareInstants(parseInstant(left.at), parseInstant(right.at)) === 0,
		});
	});

	it("orders events by instant before text", () => {
		expect(
			compareJournalPositions(
				{ at: "2026-01-01T00:00:00Z", seq: 2 },
				{ at: "2026-01-01T00:00:00.5Z", seq: 1 },
			),
		).toBe(-1);
	});
});
