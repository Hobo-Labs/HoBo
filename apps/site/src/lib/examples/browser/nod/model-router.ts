import { createAnthropic } from "@ai-sdk/anthropic";
import { createGateway } from "@ai-sdk/gateway";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { parseJsonObject } from "@hobo/core/json";
import { type LanguageModel, streamText } from "ai";
import { chatError, readChat, writeChat } from "./chat-wire.js";
import type { Generate } from "./model-route.js";
import { answerModelRequest, contextLength, modelId } from "./model-route.js";
import {
	type HarnessId,
	harnessesFor,
	type ModelChoice,
	type ModelConnection,
	parseRoute,
	routeId,
} from "./models.js";
import { providerFetch, relayToProvider } from "./provider-fetch.js";

const relayPath = "/to/";
const deliberateLimit = 8192;
const apiKey = "added-when-sent";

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
		case "openrouter":
			return createOpenAICompatible({
				name: tag,
				apiKey,
				baseURL: "https://openrouter.ai/api/v1",
				fetch: send,
			})(model);
		case "vercel":
			return createGateway({ apiKey, fetch: send })(model);
	}
}

export function offeredModels(connections: readonly ModelConnection[]) {
	return [
		modelId,
		...connections.flatMap(({ tag, model, endpoint }) =>
			[undefined, ...(endpoint ? [] : harnessesFor[tag])].map((harness) =>
				routeId({ harness, tag, model }),
			),
		),
	];
}

function modelList(connections: readonly ModelConnection[]) {
	return Response.json({
		object: "list",
		data: offeredModels(connections).map((id) => ({
			id,
			object: "model",
			owned_by: id === modelId ? "browser" : "you",
			context_length: contextLength,
		})),
	});
}

export interface Harnesses {
	start(id: HarnessId): Promise<void>;
	ask(id: HarnessId, body: string, signal: AbortSignal): Promise<Response>;
}

export function modelRouter(options: {
	choice: () => ModelChoice;
	generate: Generate;
	harness: Harnesses["ask"];
	fetcher: typeof fetch;
}) {
	return async (request: Request): Promise<Response> => {
		const { connections } = options.choice();
		const path = new URL(request.url).pathname;
		if (path.startsWith(relayPath))
			return relayToProvider(
				request,
				path.slice(relayPath.length),
				connections,
				options.fetcher,
			);
		if (request.method === "GET" && path === "/v1/models")
			return modelList(connections);
		if (request.method !== "POST" || path !== "/v1/chat/completions")
			return new Response(null, { status: 404 });
		const body = await request.text();
		const parsed = parseJsonObject(body);
		if (parsed.model === modelId)
			return answerModelRequest(parsed, options.generate, request.signal);
		const call = readChat(parsed);
		const route = parseRoute(call.model);
		const connection = connections.find(
			({ tag, model }) => tag === route?.tag && model === route.model,
		);
		if (!route || !connection)
			return chatError(
				401,
				"This model needs a key. Add it under Models in HoBo.",
			);
		if (route.harness && Object.keys(call.tools ?? {}).length)
			return options
				.harness(route.harness, body, request.signal)
				.catch((error) =>
					chatError(
						502,
						error instanceof Error ? error.message : "The harness stopped.",
					),
				);
		const { maxTokens } = call;
		const { stream } = streamText({
			model: languageModel(connection, options.fetcher),
			instructions: call.instructions,
			messages: call.messages,
			tools: call.tools,
			maxOutputTokens:
				maxTokens && maxTokens <= deliberateLimit ? maxTokens : undefined,
			abortSignal: request.signal,
			onError: () => undefined,
		});
		return writeChat(call, stream);
	};
}
