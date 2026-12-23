import { createAnthropic } from "@ai-sdk/anthropic";
import { createGateway } from "@ai-sdk/gateway";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
	isJsonArray,
	isJsonObject,
	type JsonObject,
	parseJsonObject,
} from "@hobo/core/json";
import { type LanguageModel, streamText } from "ai";
import { type ChatCall, chatError, readChat, writeChat } from "./chat-wire.js";
import { modelBalance, type Work } from "./model-balance.js";
import type { Generate } from "./model-route.js";
import { answerModelRequest, contextLength, modelId } from "./model-route.js";
import {
	type HarnessId,
	type InferenceRoute,
	type InferenceTarget,
	type ModelConnection,
	type ModelReport,
	routeId,
} from "./models.js";
import { providerFetch, relayToProvider } from "./provider-fetch.js";

const relayPath = "/to/";
const deliberateLimit = 8192;
const apiKey = "added-when-sent";
const patienceMs = 60_000;

const compatible = {
	kilo: "https://api.kilo.ai/api/gateway",
	openrouter: "https://openrouter.ai/api/v1",
};

function languageModel(
	connection: ModelConnection,
	fetcher: typeof fetch,
): LanguageModel {
	const { tag, model } = connection;
	const send = providerFetch(connection, fetcher);
	const baseURL = connection.endpoint?.replace(
		/\/(messages|chat\/completions)$/,
		"",
	);
	switch (tag) {
		case "anthropic":
			return createAnthropic({ apiKey, baseURL, fetch: send })(model);
		case "openai": {
			const openai = createOpenAI({ apiKey, baseURL, fetch: send });
			return baseURL ? openai.chat(model) : openai(model);
		}
		case "kilo":
		case "openrouter":
			return createOpenAICompatible({
				name: tag,
				apiKey,
				baseURL: compatible[connection.key ? tag : "kilo"],
				fetch: send,
			})(model);
		case "vercel":
			return createGateway({ apiKey, fetch: send })(model);
	}
}

function modelList() {
	return Response.json({
		object: "list",
		data: [
			{
				id: modelId,
				object: "model",
				owned_by: "hobo",
				context_length: contextLength,
			},
		],
	});
}

export interface Harnesses {
	start(id: HarnessId): Promise<void>;
	ask(id: HarnessId, body: string, signal: AbortSignal): Promise<Response>;
}

function workOf(parsed: JsonObject, { tools }: ChatCall): Work {
	if (!Object.keys(tools).length) return { kind: "background" };
	const messages = isJsonArray(parsed.messages) ? parsed.messages : [];
	const asked = messages.findLastIndex(
		(message) => isJsonObject(message) && message.role === "user",
	);
	return {
		kind: "chat",
		turn: JSON.stringify(messages[asked] ?? null),
		continues: asked < messages.length - 1,
	};
}

type Call = { parsed: JsonObject; body: ChatCall; signal: AbortSignal };

export function modelRouter(options: {
	routes: () => InferenceRoute[];
	generate: Generate;
	harness: Harnesses["ask"];
	fetcher: typeof fetch;
	report: (report: ModelReport) => void;
}) {
	const balance = modelBalance();
	const answers: ModelReport["answers"] = {};
	const connections = () =>
		options.routes().filter((route) => route.tag !== "browser");

	function direct(connection: ModelConnection, call: ChatCall, last: boolean) {
		return (signal: AbortSignal, progress?: () => void) => {
			const { maxTokens } = call;
			const { stream } = streamText({
				model: languageModel(connection, options.fetcher),
				instructions: call.instructions,
				messages: call.messages,
				tools: call.tools,
				maxOutputTokens:
					maxTokens && maxTokens <= deliberateLimit ? maxTokens : undefined,
				maxRetries: last ? 2 : 0,
				abortSignal: signal,
				onError: () => undefined,
			});
			return writeChat(call, stream, progress);
		};
	}

	async function ask(
		route: InferenceRoute,
		{ parsed, body, signal }: Call,
		last: boolean,
	) {
		if (route.tag === "browser")
			return answerModelRequest(parsed, options.generate, signal);
		const { harness } = route;
		if (harness && !route.endpoint && Object.keys(body.tools).length)
			return options.harness(
				harness,
				JSON.stringify({ ...parsed, model: routeId(route) }),
				signal,
			);
		const send = direct(route, body, last);
		if (last) return send(signal);
		const slow = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const wait = () => {
			clearTimeout(timer);
			timer = setTimeout(
				() => slow.abort(new Error("This provider took too long.")),
				patienceMs,
			);
		};
		wait();
		try {
			return await send(AbortSignal.any([signal, slow.signal]), wait);
		} finally {
			clearTimeout(timer);
		}
	}

	return async (request: Request): Promise<Response> => {
		const path = new URL(request.url).pathname;
		if (path.startsWith(relayPath))
			return relayToProvider(
				request,
				path.slice(relayPath.length),
				connections(),
				options.fetcher,
			);
		if (request.method === "GET" && path === "/v1/models") return modelList();
		if (request.method !== "POST" || path !== "/v1/chat/completions")
			return new Response(null, { status: 404 });
		const parsed = parseJsonObject(await request.text());
		const { signal } = request;
		const call = { parsed, body: readChat(parsed), signal };
		const work = workOf(parsed, call.body);
		const routes = balance.order(options.routes(), work);
		const failed: InferenceTarget[] = [];
		const report = (answered?: InferenceTarget) => {
			if (work.kind !== "chat") return;
			if (answered && !work.continues)
				answers[answered] = (answers[answered] ?? 0) + 1;
			const busy = new Set([...balance.resting(routes), ...failed]);
			options.report({ answered, answers: { ...answers }, busy: [...busy] });
		};
		let response = chatError(503, "Turn on a target for HoBo AI.");
		for (const [i, route] of routes.entries()) {
			balance.sent(route, work);
			response = await ask(route, call, i === routes.length - 1).catch(
				(error) =>
					chatError(
						502,
						error instanceof Error ? error.message : "The model stopped.",
					),
			);
			if (signal.aborted) return response;
			if (response.ok) {
				balance.answered(route, work);
				report(route.tag);
				return response;
			}
			balance.failed(route, response);
			failed.push(route.tag);
		}
		report();
		return response;
	};
}
