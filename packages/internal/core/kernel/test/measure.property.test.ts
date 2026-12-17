import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	durationMs,
	epochMs,
	epochMsAfter,
	epochMsFromUtc,
	MAX_EPOCH_MS,
	minorUnits,
	positiveQuantity,
	quantity,
} from "../src/measure.js";

const edgeDoubles = fc.constantFrom(
	Number.NaN,
	Number.POSITIVE_INFINITY,
	Number.NEGATIVE_INFINITY,
	-0,
	0,
	Number.MIN_VALUE,
	-Number.MIN_VALUE,
	2.2250738585072014e-308,
	Number.EPSILON,
	0.5,
	-1,
	1,
	Number.MAX_SAFE_INTEGER,
	Number.MAX_SAFE_INTEGER + 1,
	-Number.MAX_SAFE_INTEGER,
	MAX_EPOCH_MS,
	MAX_EPOCH_MS + 1,
	Number.MAX_VALUE,
	-Number.MAX_VALUE,
);
const anyDouble = fc.oneof(fc.double(), edgeDoubles);

const parsers = [
	["epochMs", epochMs, 0, MAX_EPOCH_MS],
	["durationMs", durationMs, 0, Number.MAX_SAFE_INTEGER],
	["minorUnits", minorUnits, 0, Number.MAX_SAFE_INTEGER],
	["quantity", quantity, 0, Number.MAX_SAFE_INTEGER],
	["positiveQuantity", positiveQuantity, 1, Number.MAX_SAFE_INTEGER],
] as const;

describe.each(parsers)("%s", (_name, parse, minimum, maximum) => {
	const admits = (value: number) =>
		Number.isSafeInteger(value) && value >= minimum && value <= maximum;

	it("admits exactly the whole numbers in range and returns them unchanged", () => {
		fc.assert(
			fc.property(anyDouble, (value) => {
				if (admits(value)) {
					const parsed = parse(value);
					expect(parsed).toBe(value + 0);
					expect(Object.is(parsed, -0)).toBe(false);
				} else {
					expect(() => parse(value)).toThrow(RangeError);
				}
			}),
			{ numRuns: 2000 },
		);
	});

	it("is idempotent on what it admits", () => {
		fc.assert(
			fc.property(fc.integer({ min: minimum, max: 2 ** 31 }), (value) => {
				expect(parse(parse(value))).toBe(parse(value));
			}),
		);
	});
});

describe("epochMsAfter", () => {
	it("refuses a sum beyond the representable instants", () => {
		expect(() => epochMsAfter(epochMs(MAX_EPOCH_MS), durationMs(1))).toThrow(
			RangeError,
		);
		expect(epochMsAfter(epochMs(1), durationMs(2))).toBe(3);
	});
});

describe("epochMsFromUtc", () => {
	it("round-trips every instant through its ISO text", () => {
		fc.assert(
			fc.property(fc.integer({ min: 0, max: MAX_EPOCH_MS }), (at) => {
				const text = new Date(at).toISOString();
				if (text.startsWith("+")) return;
				expect(epochMsFromUtc(text)).toBe(at);
			}),
		);
	});

	it("truncates sub-millisecond fractions", () => {
		expect(epochMsFromUtc("1970-01-01T00:00:01.123999Z")).toBe(1123);
		expect(epochMsFromUtc("1970-01-01T00:00:01.5Z")).toBe(1500);
	});

	it.each([
		"",
		"2026-12-17",
		"2026-12-17T10:00:00",
		"2026-12-17T10:00:00+00:00",
		"2026-02-30T00:00:00Z",
		"2026-12-17T24:00:00Z",
		"2026-12-17T10:00:60Z",
		"1969-12-31T23:59:59Z",
		"0050-01-01T00:00:00Z",
		"2026-12-17T10:00:00.Z",
		"NaN",
	])("refuses %j", (text) => {
		expect(() => epochMsFromUtc(text)).toThrow(RangeError);
	});
});
