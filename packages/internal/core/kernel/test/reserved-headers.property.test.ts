import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	isReservedHeaderName,
	mintReservedHeaders,
	stripReservedHeaders,
	TrustedHeaders,
} from "../src/reserved-headers.js";

const SEED = 20261219;
const RUNS = 300;

const tokenChar = fc.constantFrom(
	..."abcdefghijklmnopqrstuvwxyz0123456789-_".split(""),
);
const token = fc.string({ unit: tokenChar, minLength: 1, maxLength: 12 });
const reservedName = fc.oneof(
	token.map((rest) => `x-hobo-${rest}`),
	token.map((rest) => `x-forwarded-${rest}`),
	fc.constantFrom(
		"forwarded",
		"x-real-ip",
		"x-hobo-env-admin",
		"x-hobo-bindle-env",
		"x-hobo-principal",
		"x-forwarded-for",
	),
);
const casing = (name: string) =>
	fc
		.array(fc.boolean(), { minLength: name.length, maxLength: name.length })
		.map((upper) =>
			[...name]
				.map((char, index) => (upper[index] ? char.toUpperCase() : char))
				.join(""),
		);
const anyName = fc.oneof(reservedName, token).chain(casing);
const value = fc.string({
	unit: fc.constantFrom(...'abc XYZ019=;{}":'.split("")),
	maxLength: 16,
});
const callerHeaders = fc.array(fc.tuple(anyName, value), { maxLength: 16 });
const mintedHeaders = fc.dictionary(reservedName, value, { maxKeys: 6 });

function reservedOf(headers: Headers): Record<string, string> {
	return Object.fromEntries(
		[...headers].filter(([name]) => isReservedHeaderName(name)),
	);
}

describe("reserved headers at a trust boundary", () => {
	it("forwards no reserved header the boundary did not mint", () => {
		fc.assert(
			fc.property(callerHeaders, mintedHeaders, (caller, minted) => {
				const forwarded = mintReservedHeaders(caller, minted);
				const expected = new Headers();
				for (const [name, mintedValue] of Object.entries(minted))
					expected.set(name, mintedValue);
				expect(reservedOf(forwarded)).toEqual(reservedOf(expected));
			}),
			{ seed: SEED, numRuns: RUNS },
		);
	});

	it("keeps every caller header that is not reserved, in every input form", () => {
		fc.assert(
			fc.property(callerHeaders, (caller) => {
				const ordinary = [...new Headers(caller)].filter(
					([name]) => !isReservedHeaderName(name),
				);
				const nodeRecord = Object.fromEntries(
					[...new Headers(caller)].map(([name, headerValue]) => [
						name,
						[headerValue],
					]),
				);
				for (const input of [caller, new Headers(caller), nodeRecord])
					expect([...stripReservedHeaders(input)]).toEqual(ordinary);
			}),
			{ seed: SEED, numRuns: RUNS },
		);
	});

	it("brands only what the boundary produced", () => {
		expect(TrustedHeaders.carries(stripReservedHeaders(undefined))).toBe(true);
		expect(
			TrustedHeaders.carries(new Headers({ "x-hobo-env-admin": "yes" })),
		).toBe(false);
	});
});
