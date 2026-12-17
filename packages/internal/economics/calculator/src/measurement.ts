import type {
	MarketScenario,
	Measurement,
	Observation,
	Valuation,
} from "./_generated/cue/data_models/types.js";
import {
	addDecimal as add,
	compareDecimal as cmp,
	type Decimal,
	decimalFromBigInt,
	maxDecimal,
	multiplyDecimal as mul,
	roundDecimalToMultiple,
	DECIMAL_ZERO as zero,
} from "./decimal.js";
import { recent } from "./kernel.js";
import { amount } from "./rates.js";

const COEFFICIENT_LIMIT = 10n ** 1024n;

export function bounded(value: Decimal) {
	if (
		value.scale > 512 ||
		value.coefficient <= -COEFFICIENT_LIMIT ||
		value.coefficient >= COEFFICIENT_LIMIT
	)
		throw new RangeError("commercial arithmetic precision exceeded");
	return value;
}

export function quantize(value: Decimal, spec: Measurement | Valuation) {
	if (spec.multiple === undefined) {
		if (spec.rounding !== undefined)
			throw new RangeError("rounding requires a multiple");
		return bounded(value);
	}
	const result = roundDecimalToMultiple(
		value,
		amount(spec.multiple),
		spec.rounding ?? "ceil",
	);
	if (!result) throw new RangeError("invalid rounding multiple");
	return bounded(result);
}

function measure(spec: Measurement, samples: Observation[]) {
	const p = spec.percentileBps;
	if ((p !== undefined) !== (spec.aggregation === "percentile"))
		throw new RangeError(
			"percentile requires a rank and only applies to percentile meters",
		);
	const values = samples.map((s) =>
		quantize(mul(amount(s.value), amount(s.multiplier ?? "1")), spec),
	);
	switch (spec.aggregation) {
		case "count":
			return decimalFromBigInt(BigInt(samples.length));
		case "unique":
			return decimalFromBigInt(
				BigInt(
					new Set(
						samples.map((s) => {
							if (s.key === undefined)
								throw new RangeError("missing identity for unique meter");
							return s.key;
						}),
					).size,
				),
			);
		case "peak":
			return values.reduce(maxDecimal, zero);
		case "sum":
			return values.reduce(add, zero);
		case "latest": {
			const result = values.at(-1);
			if (!result)
				throw new RangeError(`missing market observation: ${spec.source}`);
			return result;
		}
		case "percentile": {
			const result =
				values.sort(cmp)[
					Number((BigInt(p ?? 0) * BigInt(values.length) + 9999n) / 10000n) - 1
				];
			if (!result) throw new RangeError("empty percentile sample");
			return result;
		}
	}
}

export function observations(scenario: MarketScenario, meters: Measurement[]) {
	const history = new Map<string, { at: number; sample: Observation }[]>();
	let last = -1;
	return scenario.frames.map((frame) => {
		if (frame.at <= last)
			throw new RangeError("frames must be strictly chronological");
		last = frame.at;
		for (const sample of frame.samples ?? []) {
			const observations = history.get(sample.name) ?? [];
			observations.push({ at: frame.at, sample });
			history.set(sample.name, observations);
		}
		const measured = new Map<string, Decimal>();
		for (const meter of meters) {
			const span = BigInt(meter.seconds ?? 1);
			const events = history.get(meter.source) ?? [];
			let start = events.length;
			while (start > 0) {
				const event = events[start - 1];
				if (!event || !recent(BigInt(event.at), BigInt(frame.at), span)) break;
				start--;
			}
			measured.set(
				meter.id,
				measure(
					meter,
					events.slice(start).map((event) => event.sample),
				),
			);
		}
		return { at: frame.at, signal: frame.signal ?? null, measured };
	});
}
