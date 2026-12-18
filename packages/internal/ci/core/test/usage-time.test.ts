import { assertTotalOrder, fc } from "@hobo/core/order-laws";
import { describe, expect, it } from "vitest";
import { compareCiUsageInstants } from "../src/usage-time.js";

const usageInstants = [
	"2026-01-01T00:00:00Z",
	"2026-01-01T00:00:00.000Z",
	"2026-01-01T00:00:00.000000Z",
	"2026-01-01T00:00:00.0001Z",
	"2026-01-01T00:00:00.00010Z",
	"2026-01-01T00:00:00.001Z",
	"2026-01-01T00:00:00.5Z",
	"2026-01-01T00:00:00.25Z",
	"2026-01-01T01:00:00+01:00",
	"2026-01-01T00:30:00+01:00",
];

function nanosecondsOf(text: string): bigint {
	const fraction = /\.(\d+)/u.exec(text)?.[1] ?? "";
	return (
		BigInt(Date.parse(text)) * 1_000_000n +
		BigInt(fraction.padEnd(9, "0").slice(3, 9))
	);
}

function orderedUsageInstants(left: string, right: string): number {
	const order = compareCiUsageInstants(left, right);
	if (order === undefined) throw new RangeError("usage instants must parse");
	return order;
}

describe("compareCiUsageInstants", () => {
	it("is a total order on the instant to the nanosecond", () => {
		assertTotalOrder(orderedUsageInstants, fc.constantFrom(...usageInstants), {
			equals: (left, right) => nanosecondsOf(left) === nanosecondsOf(right),
		});
	});

	it("orders sub-millisecond digits and offsets by the moment", () => {
		expect(
			compareCiUsageInstants(
				"2026-01-01T00:00:00.0001Z",
				"2026-01-01T00:00:00.00009Z",
			),
		).toBe(1);
		expect(
			compareCiUsageInstants(
				"2026-01-01T00:30:00+01:00",
				"2026-01-01T00:00:00Z",
			),
		).toBe(-1);
	});

	it("refuses text that is not an instant with an offset", () => {
		expect(
			compareCiUsageInstants("2026-01-01T00:00:00", "2026-01-01T00:00:00Z"),
		).toBeUndefined();
	});
});
