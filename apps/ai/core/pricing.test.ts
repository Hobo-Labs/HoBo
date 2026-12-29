import { expect, it } from "vitest";
import { nativeModels } from "./catalog.js";
import { tokenPrice, tokenUsage } from "./pricing.js";

function model(id: string) {
	const offer = nativeModels.find((item) => item.id === id);
	if (!offer) throw Error("Missing rate");
	return offer;
}

it("charges the cached subset of OpenAI input only once", () => {
	const usage = tokenUsage({
		prompt_tokens: 1000,
		prompt_tokens_details: { cached_tokens: 800 },
		completion_tokens: 100,
	});
	if (!usage) throw Error("Missing usage");
	const mini = model("gpt-4.1-mini");
	expect(tokenPrice(mini, usage, 0.032)).toEqual({
		micros: 320,
		cents: 0.032,
		withinBudget: true,
	});
	expect(tokenPrice(mini, usage, 0.0319)?.withinBudget).toBe(false);
	expect(
		tokenPrice(model("gpt-4o-mini"), { input: 1, output: 0, cacheRead: 1 }),
	).toMatchObject({ cents: 0.0000075, micros: 1 });
});

it("adds Claude cache reads and both write lifetimes to the native input", () => {
	const usage = tokenUsage({
		input_tokens: 100,
		cache_read_input_tokens: 1000,
		cache_creation_input_tokens: 300,
		cache_creation: {
			ephemeral_5m_input_tokens: 200,
			ephemeral_1h_input_tokens: 100,
		},
		output_tokens: 20,
	});
	expect(usage?.input).toBe(1400);
	if (!usage) throw Error("Missing usage");
	expect(tokenPrice(model("claude-sonnet-5-5"), usage)?.micros).toBe(1400);
});

it("switches the entire Haiku tariff above 100000 input tokens including cache hits", () => {
	const haiku = model("claude-haiku-5-5");
	expect(
		tokenPrice(haiku, { input: 100000, output: 10, cacheRead: 1000 })?.micros,
	).toBe(9915);
	expect(
		tokenPrice(haiku, { input: 100001, output: 10, cacheRead: 1000 })?.micros,
	).toBe(49576);
});

it("does not settle impossible discounts or writes without a duration", () => {
	expect(
		tokenUsage({
			input_tokens: 10,
			output_tokens: 2,
			input_tokens_details: { cached_tokens: 11 },
		}),
	).toBeUndefined();
	expect(
		tokenUsage({
			input_tokens: 10,
			output_tokens: 2,
			cache_creation_input_tokens: 15,
		}),
	).toBeUndefined();
	expect(
		tokenUsage({
			input_tokens: 10,
			output_tokens: 2,
			cache_read_input_tokens: -1,
		}),
	).toBeUndefined();
});
