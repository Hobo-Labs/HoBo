import { expect, it, vi } from "vitest";
import { settings } from "../config/index.js";
import { catalogPricing } from "../core/catalog-pricing.js";
import { gateway } from "../platform/gateway.js";
import { ledger } from "../platform/ledger.js";
import { meter } from "../platform/meter.js";

const id = "openrouter/openai/gpt-4.1-mini";
const prices = {
	prompt: "0.0000004",
	completion: "0.0000016",
	input_cache_read: "0.0000001",
};
const catalog = () =>
	Response.json({
		data: [
			{
				id: "openai/gpt-4.1-mini",
				architecture: {
					input_modalities: ["text"],
					output_modalities: ["text"],
				},
				supported_parameters: ["max_tokens"],
				pricing: prices,
			},
		],
	});
const config = () =>
	settings(
		{
			HOBO_AI_MODELS: id,
			HOBO_AI_DATABASE: ":memory:",
			HOBO_AI_ACCOUNTS: JSON.stringify([{ name: "demo", credits: 0.01 }]),
		},
		{
			async resolve(ref) {
				return { token: ref.slice(8) };
			},
		},
	);
it("publishes live prices and settles the same tariff with cached tokens", async () => {
	const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
		const req = new Request(url, init);
		expect(req.method).toBe("GET");
		expect(req.headers.has("authorization")).toBe(false);
		expect(req.url).toBe("https://openrouter.ai/api/v1/models");
		return catalog();
	});
	const options = await config();
	const handle = gateway(options, fetcher);
	const db = ledger(":memory:");
	const [account] = options.accounts;
	if (!account) throw Error("missing account");
	try {
		const list = await handle(
			new Request("http://localhost/v1/models", {
				headers: { authorization: "Bearer " + account.token },
			}),
		);
		expect(await list.json()).toMatchObject({
			data: [
				{ id: "hobo-ai" },
				{ id: "hobo/auto", owned_by: "hobo" },
				{
					id,
					pricing: {
						input: prices.prompt,
						output: prices.completion,
						source: {
							sourceUrl: "https://openrouter.ai/api/v1/models",
							fetchedAt: expect.any(String),
						},
					},
				},
			],
		});
		const track = meter(db, account, fetcher);
		const send = vi.fn(async () =>
			Response.json({
				usage: {
					prompt_tokens: 1000,
					prompt_tokens_details: { cached_tokens: 800 },
					completion_tokens: 100,
				},
			}),
		);
		expect(
			(await track("/v1/chat/completions", { max_tokens: 8192 }, [id], send))
				.status,
		).toBe(402);
		expect(
			(await track("/v1/chat/completions", { max_tokens: 100 }, [id], send))
				.status,
		).toBe(200);
		expect(
			await db.read(account, new URL("http://localhost/v1/credits"))?.json(),
		).toMatchObject({ total_used: "0.000320" });
		expect(
			(
				await track(
					"/v1/chat/completions",
					{ max_tokens: 100 },
					["openrouter/missing"],
					send,
				)
			).status,
		).toBe(400);
		expect(send).toHaveBeenCalledTimes(1);
		expect(fetcher).toHaveBeenCalledTimes(1);
	} finally {
		handle.close();
		db.close();
	}
});

it("prices premium cache writes and validates the provider tier boundary", () => {
	const low = "0.0000001",
		high = "0.0000005";
	const base = { input: low, output: high, input_cache_write: "0.000000125" };
	const tiers = [
		{ min: 0, max: 100001, cost: low },
		{ min: 100001, cost: high },
	];
	expect(catalogPricing({ ...base, input_tiers: tiers }, false)).toMatchObject({
		write5m: "0.125",
		longContext: { above: 100000, input: "0.5" },
	});
	expect(
		catalogPricing({ ...base, input_tiers: tiers.slice(1) }, false),
	).toBeUndefined();
	expect(
		catalogPricing({ ...base, varies_by_provider: true }, false),
	).toBeUndefined();
	expect(
		catalogPricing(
			{
				...prices,
				overrides: [
					{
						min_prompt_tokens: 100000,
						prompt: high,
						input_cache_write_1h: "0.000001",
					},
				],
			},
			true,
		),
	).toMatchObject({
		longContext: { above: 100000, input: "0.5", write1h: "1" },
	});
});
