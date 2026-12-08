import { expect, it } from "vitest";
import { createTimedOperationBoundary } from "../src/timed-operation-boundary.js";

it("rejects non-finite, zero, and excessive bounds before scheduling work", () => {
	for (const [capacity, timeout] of [
		[0, 1],
		[1, 0],
		[10_001, 1],
		[1, 300_001],
		[Number.NaN, 1],
		[1, Infinity],
	] as const)
		expect(() => createTimedOperationBoundary(capacity, timeout)).toThrow(
			"Invalid timed operation limits",
		);
	expect(createTimedOperationBoundary(1, 1).occupied()).toBe(false);
});
