declare const epochMsBrand: unique symbol;
declare const durationMsBrand: unique symbol;
declare const minorUnitsBrand: unique symbol;
declare const quantityBrand: unique symbol;
declare const positiveQuantityBrand: unique symbol;

export type EpochMs = number & { readonly [epochMsBrand]: true };
export type DurationMs = number & { readonly [durationMsBrand]: true };
export type MinorUnits = number & { readonly [minorUnitsBrand]: true };
export type Quantity = number & { readonly [quantityBrand]: true };
export type PositiveQuantity = Quantity & {
	readonly [positiveQuantityBrand]: true;
};

export const MAX_EPOCH_MS = 8_640_000_000_000_000;

const UTC_INSTANT =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/u;

function wholeNumberAtLeast(value: number, minimum: number): number {
	if (!Number.isSafeInteger(value) || value < minimum)
		throw new RangeError(
			`expected a safe integer of at least ${minimum}, got ${String(value)}`,
		);
	return value + 0;
}

export function epochMs(value: number): EpochMs {
	const whole = wholeNumberAtLeast(value, 0);
	if (whole > MAX_EPOCH_MS)
		throw new RangeError(`epoch milliseconds out of range: ${whole}`);
	return whole as EpochMs;
}

export function epochMsFromUtc(text: string): EpochMs {
	const match = UTC_INSTANT.exec(text);
	if (!match) throw new RangeError("expected a UTC instant ending in Z");
	const [, year, month, day, hour, minute, second, fraction = ""] = match;
	const parts = [year, month, day, hour, minute, second].map(Number) as [
		number,
		number,
		number,
		number,
		number,
		number,
	];
	const millis = Number(fraction.slice(0, 3).padEnd(3, "0"));
	const at = Date.UTC(
		parts[0],
		parts[1] - 1,
		parts[2],
		parts[3],
		parts[4],
		parts[5],
		millis,
	);
	const date = new Date(at);
	if (
		date.getUTCFullYear() !== parts[0] ||
		date.getUTCMonth() !== parts[1] - 1 ||
		date.getUTCDate() !== parts[2] ||
		date.getUTCHours() !== parts[3] ||
		date.getUTCMinutes() !== parts[4] ||
		date.getUTCSeconds() !== parts[5]
	)
		throw new RangeError(`not a calendar instant: ${text}`);
	return epochMs(at);
}

export function durationMs(value: number): DurationMs {
	return wholeNumberAtLeast(value, 0) as DurationMs;
}

export function epochMsAfter(at: EpochMs, duration: DurationMs): EpochMs {
	return epochMs(at + duration);
}

export function minorUnits(value: number): MinorUnits {
	return wholeNumberAtLeast(value, 0) as MinorUnits;
}

export function quantity(value: number): Quantity {
	return wholeNumberAtLeast(value, 0) as Quantity;
}

export function positiveQuantity(value: number): PositiveQuantity {
	return wholeNumberAtLeast(value, 1) as PositiveQuantity;
}
