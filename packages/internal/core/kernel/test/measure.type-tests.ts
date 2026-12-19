import {
	type DurationMs,
	durationMs,
	type EpochMs,
	epochMs,
	epochMsAfter,
	type MinorUnits,
	type PositiveQuantity,
	positiveQuantity,
	type Quantity,
	quantity,
} from "../src/measure.js";

export function rawNumbersAreNotMeasures() {
	// @ts-expect-error
	const at: EpochMs = 1;
	// @ts-expect-error
	const duration: DurationMs = 1;
	// @ts-expect-error
	const cost: MinorUnits = 1;
	// @ts-expect-error
	const count: Quantity = 1;
	// @ts-expect-error
	const vcpus: PositiveQuantity = quantity(1);
	// @ts-expect-error
	epochMsAfter(1, durationMs(1));
	// @ts-expect-error
	epochMsAfter(epochMs(1), 1);
	// @ts-expect-error
	const sum: EpochMs = epochMs(1) + durationMs(1);
	const widened: number = positiveQuantity(1);
	return [at, duration, cost, count, vcpus, sum, widened];
}
