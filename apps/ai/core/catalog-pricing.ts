import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";
import type { TokenRates } from "./catalog.js";

function rate(amount?: JsonValue) {
	if (!isJsonString(amount) || !/^\d{1,3}(?:\.\d{1,12})?$/u.test(amount))
		return;
	return String(Number((Number(amount) * 1_000_000).toFixed(6)));
}

function rates(price: JsonObject, router: boolean): TokenRates | undefined {
	const input = rate(router ? price.prompt : price.input);
	const output = rate(router ? price.completion : price.output);
	const cacheRead = rate(price.input_cache_read);
	const write5m = rate(price.input_cache_write);
	const write1h = rate(price.input_cache_write_1h);
	if (
		input === undefined ||
		output === undefined ||
		price.varies_by_provider ||
		[price.request, price.internal_reasoning].some(
			(value) => value !== undefined && rate(value) !== "0",
		) ||
		(price.input_cache_read !== undefined &&
			!(Number(cacheRead) <= Number(input))) ||
		(price.input_cache_write !== undefined && write5m === undefined) ||
		(price.input_cache_write_1h !== undefined && write1h === undefined) ||
		(input === "0" && (Number(write5m) > 0 || Number(write1h) > 0))
	)
		return;
	const result: TokenRates = { input, output, cacheRead: cacheRead ?? input };
	if (write5m) result.write5m = write5m;
	if (write1h) result.write1h = write1h;
	return result;
}

export function catalogPricing(price: JsonObject, router: boolean) {
	const base = rates(price, router);
	if (!base) return;
	const tiers = Object.keys(price).filter(
		(key) => key.endsWith("_tiers") && key !== "service_tiers",
	);
	if (!tiers.length && price.overrides === undefined) return base;
	if (router) {
		if (
			tiers.length ||
			!isJsonArray(price.overrides) ||
			price.overrides.length !== 1
		)
			return;
		const high = price.overrides[0];
		if (!isJsonObject(high)) return;
		const above = high.min_prompt_tokens;
		const next = rates(Object.assign(Object.create(null), price, high), true);
		if (
			!next ||
			!isJsonNumber(above) ||
			!Number.isSafeInteger(above) ||
			above < 1
		)
			return;
		return { ...base, longContext: { above, ...next } };
	}
	if (price.overrides !== undefined) return;
	const next = new Map(Object.entries(price));
	let boundary: number | undefined;
	for (const key of tiers) {
		const pair = next.get(key);
		if (!isJsonArray(pair) || pair.length !== 2) return;
		const [low, high] = pair;
		const field = key.slice(0, -6);
		if (
			!["input", "output", "input_cache_read", "input_cache_write"].includes(
				field,
			) ||
			!isJsonObject(low) ||
			!isJsonObject(high) ||
			low.min !== 0 ||
			low.max !== high.min ||
			!isJsonNumber(high.min) ||
			!Number.isSafeInteger(high.min) ||
			high.min <= 1 ||
			high.max !== undefined ||
			(boundary !== undefined && boundary !== high.min) ||
			rate(low.cost) !== rate(next.get(field)) ||
			!isJsonString(high.cost) ||
			rate(high.cost) === undefined
		)
			return;
		boundary = high.min;
		next.set(field, high.cost);
	}
	const upper = rates(Object.fromEntries(next), false);
	if (upper && boundary)
		return { ...base, longContext: { above: boundary - 1, ...upper } };
}
