import { type JsonObject, parseJsonObject } from "@hobo/core/json";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";
import type { Account } from "../config/accounts.js";
import type { Offer } from "../core/catalog.js";
import { chatError } from "../core/chat-wire.js";
import { chatOutputLimit } from "../core/model-route.js";
import { modelRates } from "../core/offers.js";
import { observedUsage, tokenPrice } from "../core/pricing.js";
import type { Ledger } from "./ledger.js";

function micros(cents: number) {
	const value = cents * 10000;
	return Math.ceil(value - Number.EPSILON * value);
}
function standardText(path: string, body: JsonObject) {
	if (path !== "/v1/messages" && path !== "/v1/responses")
		return path === "/run" || path === "/v1/chat/completions";
	if (
		body.service_tier &&
		!["standard", "default"].includes(String(body.service_tier))
	)
		return false;
	if (body.previous_response_id || body.conversation || body.inference_geo)
		return false;
	if (
		isJsonArray(body.tools) &&
		body.tools.some(
			(tool) =>
				!isJsonObject(tool) ||
				(tool.type !== "function" &&
					!(path === "/v1/messages" && tool.type === undefined)),
		)
	)
		return false;
	return true;
}

function estimate(
	path: string,
	body: JsonObject,
	models: string[],
	rates: Map<string, Offer>,
) {
	const output =
		path === "/v1/chat/completions"
			? (body.max_completion_tokens ?? body.max_tokens)
			: path === "/v1/responses"
				? body.max_output_tokens
				: path === "/v1/messages"
					? body.max_tokens
					: undefined;
	if (
		!isJsonNumber(output) ||
		!Number.isSafeInteger(output) ||
		output < 1 ||
		output > chatOutputLimit
	)
		return;
	const payload = JSON.stringify(body);
	const input = new TextEncoder().encode(payload).length + 256;
	const writing =
		path === "/v1/messages" && payload.includes('"cache_control":');
	let max = 0;
	for (const id of models) {
		const model = rates.get(id);
		if (!model) return;
		const price = tokenPrice(model, {
			input,
			output,
			write1h: writing ? input : 0,
		});
		if (!price) return;
		max = Math.max(max, price.micros);
	}
	return max;
}
function metadata(body: JsonObject) {
	const options = body.providerOptions;
	const gateway =
		isJsonObject(options) && isJsonObject(options.gateway)
			? options.gateway
			: body;
	const user = gateway.user ?? body.user;
	const tags = gateway.tags;
	return {
		actor: isJsonString(user) ? user.slice(0, 128) : "",
		tags: isJsonArray(tags)
			? [
					...new Set(
						tags
							.slice(0, 16)
							.filter(isJsonString)
							.map((tag) => tag.slice(0, 64)),
					),
				]
			: [],
	};
}

export function meter(
	db: Ledger,
	account: Account,
	fetcher: typeof fetch = fetch,
) {
	return async (
		path: string,
		body: JsonObject,
		models: string[],
		send: () => Promise<Response>,
		pinned?: Map<string, Offer>,
	) => {
		const bounded =
			account.credits !== undefined || account.monthly !== undefined;
		const supported = standardText(path, body);
		if (bounded && !supported)
			return chatError(400, "No standard text price for this request.");
		const rates =
			pinned ?? (await modelRates(fetcher, path === "/run" ? [] : models));
		const hold = !supported
			? undefined
			: path === "/run" && isJsonNumber(body.cents)
				? Math.round(body.cents * 10000)
				: estimate(path, body, models, rates);
		if (bounded && hold === undefined)
			return chatError(
				400,
				"A priced model and explicit output limit of 1–8192 tokens are required.",
			);
		const { actor, tags } = metadata(body);
		const requested = models[0] ?? "hobo-ai";
		const entry = db.reserve(
			account,
			requested,
			actor,
			tags,
			body.stream === true,
			hold ?? 0,
		);
		if (entry instanceof Response) return entry;
		const { id, finish, started } = entry;
		let actual = requested;
		const totals: JsonObject = Object.create(null);
		let charge: number | undefined;
		let reported = false;
		let cached = 0;
		let written = 0;
		let reason = "stop";
		let finalUsage = false;
		const chat = path === "/v1/chat/completions";
		function observe(data: JsonObject) {
			if (data.error) reason = "error";
			const value = isJsonObject(data.response)
				? data.response
				: isJsonObject(data.message)
					? data.message
					: data;
			const usage = isJsonObject(value.usage)
				? value.usage
				: isJsonObject(value.tokens)
					? value.tokens
					: {};
			Object.assign(totals, usage);
			if (
				isJsonObject(data.usage) &&
				isJsonNumber(data.usage.output_tokens) &&
				(data.type === undefined || data.type === "message_delta")
			)
				finalUsage = true;
			if (path === "/run" && isJsonNumber(value.costCents)) {
				charge = micros(value.costCents);
				reported = value.estimated === false;
				if (isJsonNumber(value.cacheReadTokens)) cached = value.cacheReadTokens;
				if (isJsonNumber(value.cacheWriteTokens))
					written = value.cacheWriteTokens;
			}
			if (isJsonString(value.tag) && isJsonString(value.model))
				actual = value.tag + "/" + value.model;
			const first = isJsonArray(data.choices) ? data.choices[0] : undefined;
			const stop = isJsonObject(first) ? first.finish_reason : data.stop_reason;
			if (isJsonString(stop)) reason = stop;
		}
		const response = await send().catch(() =>
			chatError(502, "Provider request failed."),
		);
		const latency = Date.now() - started;
		actual = response.headers.get("x-hobo-model") ?? actual;
		response.headers.set("x-generation-id", id);
		if (!response.ok) {
			finish(actual, "error", response.status < 500 ? 0 : null);
			return response;
		}
		function settle(complete = true) {
			const model = rates.get(actual);
			const tokens = observedUsage(totals);
			if (
				complete &&
				supported &&
				charge === undefined &&
				model &&
				tokens?.writeDurationsKnown
			)
				charge = tokenPrice(model, tokens)?.micros;
			finish(
				actual,
				reason,
				reason === "error" ? null : (charge ?? null),
				tokens?.input,
				tokens?.output,
				latency,
				{
					basis: reported ? "reported" : "estimated",
					cached: path === "/run" ? cached : (tokens?.cacheRead ?? 0),
					written: path === "/run" ? written : (tokens?.written ?? 0),
				},
			);
		}
		if (
			response.body &&
			response.headers.get("content-type")?.includes("text/event-stream")
		) {
			let pending = "";
			const decoder = new TextDecoder();
			const encoder = new TextEncoder();
			function line(raw: string) {
				if (!raw.startsWith("data:") || raw.trim() === "data: [DONE]")
					return raw;
				const data = parseJsonObject(raw.slice(5));
				observe(data);
				return chat
					? "data: " +
							JSON.stringify(Object.assign(Object.create(null), data, { id }))
					: raw;
			}
			const stream = response.body.pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, controller) {
						const lines = (
							pending + decoder.decode(chunk, { stream: true })
						).split("\n");
						pending = lines.pop() ?? "";
						for (const item of lines)
							controller.enqueue(encoder.encode(line(item) + "\n"));
					},
					flush(controller) {
						pending += decoder.decode();
						if (pending) controller.enqueue(encoder.encode(line(pending)));
						settle(path !== "/v1/messages" || finalUsage);
					},
				}),
			);
			return new Response(stream, { headers: response.headers });
		}
		const bytes = await response.arrayBuffer();
		const data = response.headers.get("content-type")?.includes("json")
			? parseJsonObject(new TextDecoder().decode(bytes))
			: {};
		observe(data);
		settle();
		return new Response(
			chat
				? JSON.stringify(Object.assign(Object.create(null), data, { id }))
				: bytes,
			{
				headers: response.headers,
				status: response.status,
			},
		);
	};
}
