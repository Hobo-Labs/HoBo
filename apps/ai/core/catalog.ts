import { isFresh } from "@hobo/core/freshness";
import type { JsonObject } from "@hobo/core/json";

export const keylessServer = (key: string | undefined, endpoint: string) =>
	key === "local" &&
	["127.0.0.1", "[::1]", "localhost"].includes(new URL(endpoint).hostname);

export const freeModels = {
	kilo: "kilo-auto/free",
	openrouter: "nvidia/nemotron-3-ultra-550b-a55b:free",
} as const;

export const providers = [
	{
		tag: "anthropic",
		name: "Anthropic",
		endpoint: "https://api.anthropic.com/v1/messages",
		keys: "https://console.anthropic.com/settings/keys",
		initial: "claude-haiku-5-5",
	},
	{
		tag: "openai",
		name: "OpenAI",
		endpoint: "https://api.openai.com/v1/chat/completions",
		keys: "https://platform.openai.com/api-keys",
		initial: "gpt-4.1-mini",
	},
	{
		tag: "openrouter",
		name: "OpenRouter",
		endpoint: "https://openrouter.ai/api/v1/chat/completions",
		keys: "https://openrouter.ai/settings/keys",
		initial: "google/gemma-4-31b-it:free",
	},
	{
		tag: "vercel",
		name: "Vercel",
		endpoint: "https://ai-gateway.vercel.sh/v1/chat/completions",
		keys: "https://vercel.com/ai-gateway",
		initial: "meta/llama-3.3-70b",
	},
] as const;
export const freeProviders = [
	{
		tag: "kilo",
		name: "Kilo",
		endpoint: "https://api.kilo.ai/api/gateway/chat/completions",
		keys: "https://kilo.ai/terms",
		privacy: "https://kilo.ai/privacy",
		initial: freeModels.kilo,
	},
] as const;
export const openTerms = [
	...freeProviders,
	{
		tag: "openrouter",
		name: "OpenRouter",
		keys: "https://openrouter.ai/terms",
		privacy: "https://openrouter.ai/privacy",
	},
] as const;
export type Provider =
	| (typeof providers)[number]
	| (typeof freeProviders)[number];
export const outputTokens = 128;
export const answerAfterThinkingTokens = 1024;
export type Selection = { tag: string; id: string };
export type TokenRates = {
	input: string;
	output: string;
	cacheRead?: string;
	write5m?: string;
	write1h?: string;
};
export type Offer = Selection &
	TokenRates & {
		name: string;
		provider: string;
		longContext?: TokenRates & { above: number };
		source?: { sourceUrl: string; fetchedAt: string };
		canonical?: string;
		withoutTools?: boolean;
		messagesFields?: JsonObject;
		outputTokens?: number;
		maxOutput?: number;
		context?: number;
	};
export const outputLimit = (offer: Offer) => offer.outputTokens ?? outputTokens;
export type Policy = { routes: Selection[] };
export type Question = {
	prompt: string;
	preference: "economy" | "quality" | "auto";
};
export type RequestPolicy = Question & { cents: number; policy?: Policy };
export type Endpoints = Record<string, { url: string; model: Offer }>;
export const COST_SOURCE = {
	anthropic: {
		sourceUrl: "https://platform.claude.com/docs/en/about-claude/pricing",
		transcribedOn: "2026-12-29",
		readBy: "agent",
	},
	openai: {
		sourceUrl: "https://developers.openai.com/api/docs/pricing",
		transcribedOn: "2026-12-29",
		readBy: "agent",
	},
} as const;

export const nativeModels: Offer[] = [
	{
		tag: "anthropic",
		provider: "Anthropic",
		id: "claude-haiku-5-5",
		name: "Claude Haiku 5.5",
		input: "0.1",
		output: "0.5",
		cacheRead: "0.01",
		write5m: "0.125",
		write1h: "0.20",
		longContext: {
			above: 100000,
			input: "0.50",
			output: "2.50",
			cacheRead: "0.05",
			write5m: "0.625",
			write1h: "1",
		},
		messagesFields: {
			thinking: { type: "disabled" },
			output_config: { effort: "low" },
		},
	},
	{
		tag: "anthropic",
		provider: "Anthropic",
		id: "claude-sonnet-5-5",
		name: "Claude Sonnet 5.5",
		input: "2",
		output: "10",
		cacheRead: "0.10",
		write5m: "2.50",
		write1h: "4",
		messagesFields: {
			thinking: { type: "between_tools" },
			output_config: { effort: "low" },
		},
	},
	{
		tag: "anthropic",
		provider: "Anthropic",
		id: "claude-opus-5-5",
		name: "Claude Opus 5.5",
		input: "4",
		output: "20",
		cacheRead: "0.20",
		write5m: "5",
		write1h: "8",
		messagesFields: { output_config: { effort: "low" } },
		outputTokens: answerAfterThinkingTokens,
	},
	{
		tag: "openai",
		provider: "OpenAI",
		id: "gpt-4.1-mini",
		name: "GPT-4.1 mini",
		input: "0.4",
		output: "1.6",
		cacheRead: "0.10",
	},
	{
		tag: "openai",
		provider: "OpenAI",
		id: "gpt-4.1-nano",
		name: "GPT-4.1 nano",
		input: "0.1",
		output: "0.4",
		cacheRead: "0.025",
	},
	{
		tag: "openai",
		provider: "OpenAI",
		id: "gpt-4.1",
		name: "GPT-4.1",
		input: "2",
		output: "8",
		cacheRead: "0.50",
	},
	{
		tag: "openai",
		provider: "OpenAI",
		id: "gpt-4o-mini",
		name: "GPT-4o mini",
		input: "0.15",
		output: "0.6",
		cacheRead: "0.075",
	},
];
export const offerLifetime = 60_000;
export const offersFresh = (fetchedAt: number, nowMs = Date.now()) =>
	isFresh(fetchedAt, nowMs, offerLifetime, 0);
export const modelId = /^[a-z0-9][a-z0-9._:/-]{0,119}$/iu;
export function customEndpoint(tag: string, value: string) {
	if (tag !== "anthropic" && tag !== "openai")
		throw new Error("Use an official gateway endpoint.");
	const url = URL.parse(value);
	if (
		!url ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		(url.protocol !== "https:" &&
			!(
				url.protocol === "http:" &&
				["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
			))
	)
		throw new Error(
			"Use a trusted HTTPS endpoint or a local server. Leave credentials out of the URL.",
		);
	const path = tag === "anthropic" ? "/messages" : "/chat/completions";
	url.pathname = url.pathname.replace(/\/+$/u, "");
	if (!url.pathname.endsWith(path))
		url.pathname = (url.pathname === "/" ? "/v1" : url.pathname) + path;
	return url.href;
}
