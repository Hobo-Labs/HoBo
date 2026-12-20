import { describe, expect, it } from "vitest";
import {
	turboConcurrency,
	turboConcurrencyArg,
} from "../lib/turbo-concurrency.ts";

describe("turbo concurrency", () => {
	it("defaults only a missing value to one task per CPU", () => {
		expect(turboConcurrency({})).toBe("100%");
		expect(turboConcurrency({ HOBO_TURBO_CONCURRENCY: "" })).toBe("100%");
	});

	it("passes a set value through as the turbo argument", () => {
		expect(turboConcurrencyArg({ HOBO_TURBO_CONCURRENCY: "1" })).toBe(
			"--concurrency=1",
		);
		expect(turboConcurrency({ HOBO_TURBO_CONCURRENCY: "50%" })).toBe("50%");
	});

	it("refuses a value padded with whitespace instead of defaulting it", () => {
		expect(() => turboConcurrency({ HOBO_TURBO_CONCURRENCY: " 4 " })).toThrow(
			/HOBO_TURBO_CONCURRENCY/u,
		);
		expect(() => turboConcurrency({ HOBO_TURBO_CONCURRENCY: "   " })).toThrow(
			/HOBO_TURBO_CONCURRENCY/u,
		);
	});
});
