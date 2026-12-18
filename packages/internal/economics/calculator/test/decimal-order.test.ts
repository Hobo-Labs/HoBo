import { assertTotalOrder, fc } from "@hobo/core/order-laws";
import { it } from "vitest";
import {
	compareDecimal,
	type Decimal,
	formatDecimal,
	parseDecimal,
} from "../src/decimal.js";
import { compareAligned } from "../src/kernel.js";

const decimals = fc
	.record({
		coefficient: fc.oneof(
			fc.bigInt({ min: -12n, max: 12n }),
			fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }),
		),
		scale: fc.nat({ max: 6 }),
	})
	.map((raw): Decimal => {
		const parsed = parseDecimal(formatDecimal(raw));
		if (parsed === undefined) throw new RangeError("unparseable decimal");
		return parsed;
	});

it("orders decimals totally by value", () => {
	assertTotalOrder(compareDecimal, decimals);
});

it("orders aligned coefficients totally", () => {
	assertTotalOrder(
		(left: bigint, right: bigint) => Number(compareAligned(left, right)),
		fc.oneof(fc.bigInt({ min: -5n, max: 5n }), fc.bigInt()),
	);
});
