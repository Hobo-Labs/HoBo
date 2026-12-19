import { minorUnits } from "@hobo/core/measure";
import { allocationQuote } from "../src/index.js";

export function allocationPricesAreMinorUnits() {
	// @ts-expect-error
	allocationQuote(1, [], 1, 3);
	// @ts-expect-error
	allocationQuote(1, [], 1, Number.NaN);
	const paid: number = allocationQuote(1, [], 1, minorUnits(3)).paid;
	return paid;
}
