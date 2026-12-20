import type { MinorUnits } from "@hobo/core/measure";
import { parseAmount } from "./_generated/cue/data_models/parse.js";
import {
	addDecimal,
	DECIMAL_ZERO,
	type Decimal,
	formatDecimal,
} from "./decimal.js";
import {
	affordable,
	freeRemaining,
	midpoint,
	payable,
	takeAvailable,
} from "./kernel.js";
import { amount } from "./rates.js";

function wireDecimal(value: number): Decimal {
	if (!Number.isFinite(value) || value < 0)
		throw new Error("invalid allocation quantity");
	const [coefficient = "", exponentText = "0"] = value.toString().split("e");
	const [whole = "", fraction = ""] = coefficient.split(".");
	const scale = fraction.length - Number(exponentText);
	return {
		coefficient:
			BigInt(`${whole}${fraction}`) * 10n ** BigInt(Math.max(0, -scale)),
		scale: Math.max(scale, 0),
	};
}
function units(value: Decimal, scale: number) {
	return value.coefficient * 10n ** BigInt(scale - value.scale);
}
function project(bound: Decimal, divisor = 1n) {
	const view = new DataView(new ArrayBuffer(8));
	const read = (bits: bigint) => {
		view.setBigUint64(0, bits);
		return view.getFloat64(0);
	};
	const fits = (number: number) => {
		const value = wireDecimal(number);
		const scale = Math.max(bound.scale, value.scale);
		return affordable(units(value, scale), divisor, units(bound, scale));
	};
	if (divisor === 1n) {
		const exact = Number(formatDecimal(bound));
		if (Number.isFinite(exact)) {
			const value = wireDecimal(exact);
			const scale = Math.max(value.scale, bound.scale);
			if (units(value, scale) === units(bound, scale)) return exact;
		}
	}
	let low = 0n;
	let high = 0x7ff0000000000000n;
	while (high - low > 1n) {
		const mid = midpoint(low, high);
		if (fits(read(mid))) low = mid;
		else high = mid;
	}
	const result = read(low);
	if (!fits(result) || (high < 0x7ff0000000000000n && fits(read(high))))
		throw new RangeError("invalid allocation projection");
	return result;
}
export function divideDecimalAtMost(value: number, divisor: number) {
	if (
		!Number.isFinite(value) ||
		value < 0 ||
		value > Number.MAX_SAFE_INTEGER ||
		!Number.isSafeInteger(divisor) ||
		divisor < 1
	)
		throw new Error("invalid allocation conversion");
	return project(wireDecimal(value), BigInt(divisor));
}

function allocate(
	available: Decimal,
	consumed: readonly Decimal[],
	duration: Decimal,
) {
	const scale = consumed.reduce(
		(max, item) => Math.max(max, item.scale),
		Math.max(available.scale, duration.scale),
	);
	const used = consumed.reduce((sum, item) => sum + units(item, scale), 0n);
	const free = freeRemaining(units(available, scale), used);
	return {
		free: { coefficient: free, scale },
		reserved: {
			coefficient: takeAvailable(free, units(duration, scale)),
			scale,
		},
	};
}
function bill(duration: Decimal, reserved: Decimal, rate: bigint) {
	const scale = Math.max(duration.scale, reserved.scale);
	const divisor = 10n ** BigInt(scale);
	return payable(units(duration, scale), units(reserved, scale), rate, divisor);
}
function exact(text: string) {
	return amount(parseAmount(text));
}
export function allocationQuoteExact(
	available: string,
	consumed: readonly string[],
	minutes: string,
	price: string,
) {
	const duration = exact(minutes);
	const rate = exact(price);
	if (rate.scale !== 0)
		throw new RangeError("expected an integer allocation price");
	const { free, reserved } = allocate(
		exact(available),
		consumed.map(exact),
		duration,
	);
	return {
		free: formatDecimal(addDecimal(free, DECIMAL_ZERO)),
		reservedFree: formatDecimal(addDecimal(reserved, DECIMAL_ZERO)),
		paid: bill(duration, reserved, rate.coefficient).toString(),
	};
}
export function allocationQuote(
	available: number,
	consumed: readonly number[],
	minutes: number,
	price: MinorUnits,
) {
	if (!Number.isSafeInteger(price) || price < 0)
		throw new Error("invalid allocation price");
	const duration = wireDecimal(minutes);
	const { free, reserved } = allocate(
		wireDecimal(available),
		consumed.map(wireDecimal),
		duration,
	);
	const reservedFree = project(reserved);
	const paid = bill(duration, wireDecimal(reservedFree), BigInt(price));
	if (paid > BigInt(Number.MAX_SAFE_INTEGER))
		throw new RangeError("unsafe settlement cost");
	return {
		free: project(free),
		reservedFree,
		paid: Number(paid) as MinorUnits,
	};
}

function nonnegative(value: number) {
	if (!Number.isSafeInteger(value) || value < 0)
		throw new RangeError("unsafe forecast input");
	return BigInt(value);
}
function ceiling(n: bigint, d: bigint) {
	return (n + (d - 1n)) / d;
}

export function forecastUsage(input: {
	elapsedMs: number;
	remainingMs: number;
	spent: number;
	workload: number;
	included: number;
	level: boolean;
	whole: boolean;
}) {
	const elapsed = nonnegative(input.elapsedMs);
	if (!elapsed) throw new RangeError("empty observation window");
	const remaining = nonnegative(input.remainingMs);
	const prior = wireDecimal(input.spent);
	const load = wireDecimal(input.workload);
	const places = Math.max(prior.scale, load.scale);
	const radix = 10n ** BigInt(places);
	const divisor = elapsed * radix;
	const spent = units(prior, places);
	const workload = units(load, places);
	const included = nonnegative(input.included) * radix;
	const { level, whole } = input;
	const raw = level
		? workload * elapsed
		: spent * elapsed + workload * remaining;
	const count = ceiling(raw, divisor);
	const billed = whole ? count * divisor : raw;
	const extra = billed - included * elapsed;
	const rate = level ? 0n : workload;
	const left = included - (level ? workload : spent);
	const runsOut =
		left <= 0n ? 0n : rate === 0n ? undefined : (left * elapsed) / rate;
	const fraction =
		included === 0n
			? raw > 0n
				? Number.POSITIVE_INFINITY
				: 0
			: project({ coefficient: raw, scale: 0 }, elapsed * included);
	return {
		count,
		runsOut,
		fraction,
		windowMs: elapsed,
		places,
		excessTime: extra > 0n ? extra : 0n,
	};
}

export type ForecastCharge = Readonly<{
	windowMs: bigint;
	places: number;
	excessTime: bigint;
	priceMicros: number;
}>;

export function forecastCostMicros(
	elapsedMs: number,
	feeMicros: number,
	lines: readonly ForecastCharge[],
) {
	const elapsed = nonnegative(elapsedMs);
	if (!elapsed) throw new RangeError("empty observation window");
	const fee = nonnegative(feeMicros);
	let total: Decimal = { coefficient: fee * elapsed, scale: 0 };
	for (const line of lines) {
		if (line.windowMs !== elapsed)
			throw new RangeError("forecast window mismatch");
		if (line.excessTime < 0n) throw new RangeError("negative forecast overage");
		if (
			!Number.isSafeInteger(line.places) ||
			line.places < 0 ||
			line.places > 346
		)
			throw new RangeError("invalid forecast scale");
		const price = wireDecimal(line.priceMicros);
		total = addDecimal(total, {
			coefficient: line.excessTime * price.coefficient,
			scale: price.scale + line.places,
		});
	}
	return ceiling(total.coefficient, elapsed * 10n ** BigInt(total.scale));
}

export function forecastHeadroomMs(horizonMs: number, factor: number) {
	const horizon = nonnegative(horizonMs);
	const multiplier = wireDecimal(factor);
	if (factor < 1) throw new RangeError("invalid headroom multiplier");
	return ceiling(
		horizon * multiplier.coefficient,
		10n ** BigInt(multiplier.scale),
	);
}
