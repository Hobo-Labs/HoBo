import fc from "fast-check";
import { expect, it } from "vitest";
import {
	addDecimal,
	compareDecimal,
	DECIMAL_ZERO,
	type Decimal,
	formatDecimal,
	prorate,
	prorateSlice,
} from "../src/index.js";

const cents = (minorUnits: bigint): Decimal => ({
	coefficient: minorUnits,
	scale: 2,
});

const partitionedCredit = fc
	.record({
		acquisition: fc.bigInt({ min: 0n, max: 10n ** 15n }),
		parts: fc.array(fc.bigInt({ min: 0n, max: 10n ** 12n }), {
			minLength: 1,
			maxLength: 40,
		}),
	})
	.filter(({ parts }) => parts.some((part) => part > 0n));

it("prorated slices of a fully consumed credit sum exactly to its acquisition", () => {
	fc.assert(
		fc.property(partitionedCredit, ({ acquisition, parts }) => {
			const face = cents(parts.reduce((sum, part) => sum + part, 0n));
			let consumedBefore = DECIMAL_ZERO;
			let basis = DECIMAL_ZERO;
			for (const part of parts) {
				const slice = prorateSlice(
					consumedBefore,
					cents(part),
					cents(acquisition),
					face,
				);
				if (!slice) throw new Error("face is positive");
				expect(slice.coefficient >= 0n).toBe(true);
				basis = addDecimal(basis, slice);
				consumedBefore = addDecimal(consumedBefore, cents(part));
			}
			expect(compareDecimal(basis, cents(acquisition))).toBe(0);
		}),
		{ numRuns: 500 },
	);
});

it("prices a slice like a single proration of the same consumption", () => {
	fc.assert(
		fc.property(
			fc.bigInt({ min: 1n, max: 10n ** 12n }),
			fc.bigInt({ min: 0n, max: 10n ** 12n }),
			fc.bigInt({ min: 0n, max: 10n ** 12n }),
			(face, acquisition, consumed) => {
				expect(
					prorateSlice(
						DECIMAL_ZERO,
						cents(consumed),
						cents(acquisition),
						cents(face),
					),
				).toEqual(prorate(cents(consumed), cents(acquisition), cents(face)));
			},
		),
	);
});

it("fully consumes a credit bought for 2 with face 3 in thirds without exceeding its basis", () => {
	const third = cents(100n);
	const slices = [0n, 100n, 200n].map((before) =>
		prorateSlice(cents(before), third, cents(200n), cents(300n)),
	);
	expect(slices.map((slice) => slice && formatDecimal(slice))).toEqual([
		"0.666666666666666667",
		"0.666666666666666666",
		"0.666666666666666667",
	]);
});

it("leaves a zero face unpriced", () => {
	expect(
		prorateSlice(DECIMAL_ZERO, cents(1n), cents(2n), DECIMAL_ZERO),
	).toBeUndefined();
});
