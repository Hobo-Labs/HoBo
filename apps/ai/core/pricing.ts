import { isJsonNumber, isJsonObject, type JsonObject } from "@hobo/core/json";
import {
	compareProviders,
	parseComparisonRequest,
} from "@hobo/economics-calculator";
import type { Offer, TokenRates } from "./catalog.js";

type Tokens = {
	input: number;
	output: number;
	cacheRead?: number;
	write5m?: number;
	write1h?: number;
};

function count(value: JsonObject[string] | undefined) {
	if (value === undefined) return 0;
	return isJsonNumber(value) && Number.isSafeInteger(value) && value >= 0
		? value
		: Number.NaN;
}

export function observedUsage(usage: JsonObject) {
	const raw = usage.prompt_tokens ?? usage.input_tokens ?? usage.input;
	const completion =
		usage.completion_tokens ?? usage.output_tokens ?? usage.output;
	if (raw === undefined || completion === undefined) return;
	const details = usage.prompt_tokens_details ?? usage.input_tokens_details;
	if (details != null && !isJsonObject(details)) return;
	const cacheRead = count(
		usage.cache_read_input_tokens ?? details?.cached_tokens,
	);
	const writes = usage.cache_creation;
	if (writes != null && !isJsonObject(writes)) return;
	const write5m = count(writes?.ephemeral_5m_input_tokens);
	const write1h = count(writes?.ephemeral_1h_input_tokens);
	const written = count(
		usage.cache_creation_input_tokens ??
			details?.cache_write_tokens ??
			write5m + write1h,
	);
	const classified = write5m + write1h;
	if (
		!Number.isSafeInteger(written) ||
		!Number.isSafeInteger(classified) ||
		classified > written
	)
		return;
	const separate =
		usage.cache_read_input_tokens !== undefined ||
		usage.cache_creation_input_tokens !== undefined ||
		writes != null;
	const input = count(raw) + (separate ? cacheRead + written : 0);
	const output = count(completion);
	if (
		!Number.isSafeInteger(input + output) ||
		input < cacheRead + written ||
		!Number.isFinite(cacheRead)
	)
		return;
	return {
		input,
		output,
		cacheRead,
		write5m,
		write1h,
		written,
		writeDurationsKnown: classified === written,
	};
}

export function tokenUsage(usage: JsonObject): Tokens | undefined {
	const tokens = observedUsage(usage);
	return tokens?.writeDurationsKnown ? tokens : undefined;
}

export function tokenPrice(offer: Offer, tokens: Tokens, budgetCents?: number) {
	const rates: TokenRates =
		offer.longContext && tokens.input > offer.longContext.above
			? offer.longContext
			: offer;
	const { input, output, cacheRead = 0, write5m = 0, write1h = 0 } = tokens;
	const ordinary = input - cacheRead - write5m - write1h;
	const meters = [
		{ dimension: "input", quantity: ordinary, price: rates.input },
		{ dimension: "output", quantity: output, price: rates.output },
		{
			dimension: "cache-read",
			quantity: cacheRead,
			price: rates.cacheRead ?? rates.input,
		},
		{ dimension: "write-short", quantity: write5m, price: rates.write5m },
		{ dimension: "write-long", quantity: write1h, price: rates.write1h },
	].filter((m) => m.quantity !== 0);
	if (
		!meters.length ||
		meters.some(
			(m) =>
				m.price === undefined ||
				!Number.isSafeInteger(m.quantity) ||
				m.quantity < 0,
		)
	)
		return;
	const request = {
		at: Math.floor(Date.now() / 1000),
		usage: meters.map(({ dimension, quantity }) => ({
			dimension,
			unit: "token",
			quantity: String(quantity),
		})),
		offers: [
			{
				id: "text",
				currency: "USD",
				fixed: "0",
				rates: meters.map(({ dimension, price }) => ({
					dimension,
					unit: "token",
					per: "1000000",
					baseline: "0",
					mode: "graduated",
					settlement: "cash",
					bands: [{ from: "0", price: price ?? "0", flat: "0" }],
				})),
			},
		],
	};
	const [row] = compareProviders(
		parseComparisonRequest(
			budgetCents === undefined
				? request
				: { ...request, budget: (budgetCents / 100).toFixed(6) },
		),
	);
	if (row?.status !== "estimated" || !row.cash) return;
	const [whole, fraction = ""] = row.cash.split(".");
	const micros =
		Number(whole) * 1e6 +
		Number(fraction.slice(0, 6).padEnd(6, "0")) +
		Number(/[1-9]/u.test(fraction.slice(6)));
	if (!Number.isSafeInteger(micros)) return;
	return {
		cents: Number(row.cash + "e2"),
		micros,
		withinBudget: row.withinBudget === true,
	};
}
