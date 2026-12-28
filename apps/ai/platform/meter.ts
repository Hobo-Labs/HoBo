import { type JsonObject, parseJsonObject } from "@hobo/core/json";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";
import type { Account } from "../config/accounts.js";
import { nativeModels } from "../core/catalog.js";
import { chatError } from "../core/chat-wire.js";
import type { Ledger } from "./ledger.js";

export function rate(id: string) {
	return nativeModels.find((item) => item.tag + "/" + item.id === id);
}
function micros(cents: number) {
	const value = cents * 10000;
	return Math.ceil(value - Number.EPSILON * value);
}
function estimate(path: string, body: JsonObject, models: string[]) {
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
		output > 8192
	)
		return;
	const input = new TextEncoder().encode(JSON.stringify(body)).length + 256;
	let max = 0;
	for (const id of models) {
		const model = rate(id);
		if (!model) return;
		max = Math.max(
			max,
			Math.ceil(input * Number(model.input) + output * Number(model.output)),
		);
	}
	return max;
}
function count(value: JsonObject[string] | undefined) {
	return isJsonNumber(value) && Number.isSafeInteger(value) && value >= 0
		? value
		: undefined;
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

export function meter(db: Ledger, account: Account) {
	return async (
		path: string,
		body: JsonObject,
		models: string[],
		send: () => Promise<Response>,
	) => {
		const bounded =
			account.credits !== undefined || account.monthly !== undefined;
		const hold =
			path === "/run" && isJsonNumber(body.cents)
				? Math.round(body.cents * 10000)
				: estimate(path, body, models);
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
		let input: number | undefined;
		let output: number | undefined;
		let charge: number | undefined;
		let reason = "stop";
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
			input =
				count(usage.prompt_tokens ?? usage.input_tokens ?? usage.input) ??
				input;
			output =
				count(usage.completion_tokens ?? usage.output_tokens ?? usage.output) ??
				output;
			if (isJsonNumber(value.costCents)) charge = micros(value.costCents);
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
		function settle() {
			const model = rate(actual);
			if (
				charge === undefined &&
				model &&
				input !== undefined &&
				output !== undefined &&
				input + output > 0
			)
				charge = Math.ceil(
					input * Number(model.input) + output * Number(model.output),
				);
			finish(
				actual,
				reason,
				reason === "error" ? null : (charge ?? null),
				input,
				output,
				latency,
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
						settle();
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
