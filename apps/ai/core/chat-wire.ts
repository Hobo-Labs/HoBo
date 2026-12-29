import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import {
	APICallError,
	type AssistantContent,
	jsonSchema,
	type ModelMessage,
	type TextStreamPart,
	type ToolContent,
	type ToolSet,
	tool,
	type UserContent,
} from "ai";

type Details = { description?: string };
export type ChatCall = {
	model: string;
	instructions: string;
	messages: ModelMessage[];
	tools: ToolSet;
	maxTokens?: number | undefined;
	stream: boolean;
};

type Parts = AsyncIterable<TextStreamPart<ToolSet>>;

export const chatError = (
	status: number,
	message: string,
	retryAfter?: string,
) =>
	Response.json(
		{ error: { message } },
		{ status, headers: retryAfter ? { "retry-after": retryAfter } : {} },
	);

function userContent(content: JsonValue | undefined): UserContent {
	if (isJsonString(content)) return content;
	if (!isJsonArray(content)) return "";
	const parts: Exclude<UserContent, string> = [];
	for (const part of content) {
		if (!isJsonObject(part)) continue;
		const image = part.image_url;
		if (isJsonString(part.text)) parts.push({ type: "text", text: part.text });
		else if (isJsonObject(image) && isJsonString(image.url))
			parts.push({ type: "image", image: image.url });
	}
	return parts;
}

export function plainText(content: JsonValue | undefined): string {
	if (isJsonString(content)) return content;
	return (isJsonArray(content) ? content : [])
		.map((part) =>
			isJsonObject(part) && isJsonString(part.text) ? part.text : "",
		)
		.join("");
}

function toolCalls(calls: JsonValue | undefined) {
	return (isJsonArray(calls) ? calls : []).flatMap((call) => {
		if (!isJsonObject(call) || !isJsonObject(call.function)) return [];
		const { name, arguments: input } = call.function;
		if (!isJsonString(call.id) || !isJsonString(name)) return [];
		return [
			{
				type: "tool-call" as const,
				toolCallId: call.id,
				toolName: name,
				input: isJsonString(input) && input ? parseJsonObject(input) : {},
			},
		];
	});
}

function toolSet(list: JsonValue | undefined): ToolSet {
	const tools: ToolSet = {};
	for (const item of isJsonArray(list) ? list : []) {
		if (!isJsonObject(item) || !isJsonObject(item.function)) continue;
		const { name, description, parameters } = item.function;
		if (!isJsonString(name)) continue;
		const schema: JsonObject = isJsonObject(parameters) ? parameters : {};
		const details: Details = {};
		if (isJsonString(description)) details.description = description;
		tools[name] = tool({
			...details,
			inputSchema: jsonSchema({ type: "object", ...schema }),
		});
	}
	return tools;
}

export function readChat(body: JsonObject): ChatCall {
	if (!isJsonString(body.model) || !isJsonArray(body.messages))
		throw new TypeError("Send a model and a list of messages.");
	const instructions: string[] = [];
	const messages: ModelMessage[] = [];
	const names = new Map<string, string>();
	for (const message of body.messages) {
		if (!isJsonObject(message)) continue;
		const { role, content } = message;
		if (role === "system" || role === "developer")
			instructions.push(plainText(content));
		else if (role === "user")
			messages.push({ role, content: userContent(content) });
		else if (role === "assistant") {
			const calls = toolCalls(message.tool_calls);
			for (const call of calls) names.set(call.toolCallId, call.toolName);
			const text = plainText(content);
			const parts: Exclude<AssistantContent, string> = [
				...(text ? [{ type: "text" as const, text }] : []),
				...calls,
			];
			if (parts.length) messages.push({ role, content: parts });
		} else if (role === "tool" && isJsonString(message.tool_call_id)) {
			const result: ToolContent[number] = {
				type: "tool-result",
				toolCallId: message.tool_call_id,
				toolName: names.get(message.tool_call_id) ?? "",
				output: { type: "text", value: plainText(content) },
			};
			const last = messages.at(-1);
			if (last?.role === "tool") last.content.push(result);
			else messages.push({ role, content: [result] });
		}
	}
	return {
		model: body.model,
		instructions: instructions.join("\n\n"),
		messages,
		tools: toolSet(body.tools),
		maxTokens: [body.max_completion_tokens, body.max_tokens].find(isJsonNumber),
		stream: body.stream === true,
	};
}

function failure(error: Error) {
	const refusal = APICallError.isInstance(error) ? error : undefined;
	const status = refusal?.statusCode;
	return {
		status: status && status >= 400 ? status : 502,
		message: error.message,
		retryAfter: refusal?.responseHeaders?.["retry-after"],
	};
}

const finishes = new Map([
	["length", "length"],
	["content-filter", "content_filter"],
]);

const asError = (cause: Parameters<typeof String>[0]) =>
	cause instanceof Error ? cause : new Error(String(cause));

const emptyReply = "The model sent an empty reply.";
type PromptTokenDetails = {
	cached_tokens?: number;
	cache_write_tokens?: number;
};
type Step = { delta?: JsonObject; finish?: string; usage?: JsonObject };

async function* steps(parts: Parts): AsyncGenerator<Step> {
	let calls = 0;
	for await (const part of parts) {
		if (part.type === "error") throw part.error;
		if (part.type === "abort")
			throw new Error(part.reason ?? "The model stopped before it finished.");
		if (part.type === "text-delta" && part.text)
			yield { delta: { content: part.text } };
		else if (part.type === "reasoning-delta" && part.text)
			yield { delta: { reasoning_content: part.text } };
		else if (part.type === "tool-call" && !part.providerExecuted)
			yield {
				delta: {
					tool_calls: [
						{
							index: calls++,
							id: part.toolCallId,
							type: "function",
							function: {
								name: part.toolName,
								arguments: JSON.stringify(part.input),
							},
						},
					],
				},
			};
		else if (part.type === "finish") {
			const { inputTokens, outputTokens, inputTokenDetails } = part.totalUsage;
			const details: PromptTokenDetails = {};
			if (inputTokenDetails?.cacheReadTokens)
				details.cached_tokens = inputTokenDetails.cacheReadTokens;
			if (inputTokenDetails?.cacheWriteTokens)
				details.cache_write_tokens = inputTokenDetails.cacheWriteTokens;
			yield {
				finish: calls
					? "tool_calls"
					: (finishes.get(part.finishReason) ?? "stop"),
				usage:
					inputTokens === undefined || outputTokens === undefined
						? {}
						: {
								prompt_tokens: inputTokens,
								prompt_tokens_details: details,
								completion_tokens: outputTokens,
								total_tokens: inputTokens + outputTokens,
							},
			};
		}
	}
}

async function whole(
	model: string,
	first: Step,
	source: AsyncGenerator<Step>,
	progress: () => void,
) {
	let content = "";
	const calls: JsonValue[] = [];
	let finish = "stop";
	let usage: JsonObject = {};
	const add = (step: Step) => {
		progress();
		if (isJsonString(step.delta?.content)) content += step.delta.content;
		if (isJsonArray(step.delta?.tool_calls))
			calls.push(...step.delta.tool_calls);
		finish = step.finish ?? finish;
		usage = step.usage ?? usage;
	};
	add(first);
	for await (const step of source) add(step);
	if (!content && !calls.length) throw new Error(emptyReply);
	const answer = { role: "assistant", content };
	const message: JsonObject = calls.length
		? { ...answer, tool_calls: calls }
		: answer;
	return Response.json({
		id: `chatcmpl-${crypto.randomUUID()}`,
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model,
		choices: [
			{
				index: 0,
				message,
				finish_reason: finish,
			},
		],
		usage,
	});
}

export async function writeChat(
	{ model, stream }: Pick<ChatCall, "model" | "stream">,
	parts: Parts,
	progress: () => void = () => {},
): Promise<Response> {
	const source = steps(parts);
	try {
		const first = await source.next();
		if (first.done || !first.value.delta) throw new Error(emptyReply);
		if (!stream) return await whole(model, first.value, source, progress);
		const id = `chatcmpl-${crypto.randomUUID()}`;
		const created = Math.floor(Date.now() / 1000);
		const encoder = new TextEncoder();
		const body = new ReadableStream<Uint8Array>({
			async start(controller) {
				const send = (value: JsonObject) =>
					controller.enqueue(
						encoder.encode(`data: ${JSON.stringify(value)}\n\n`),
					);
				const line = (step: Step) => {
					const chunk = {
						id,
						object: "chat.completion.chunk",
						created,
						model,
						choices: [
							{
								index: 0,
								delta: step.delta ?? {},
								finish_reason: step.finish ?? null,
							},
						],
					};
					send(step.usage ? { ...chunk, usage: step.usage } : chunk);
				};
				try {
					line({ delta: { role: "assistant", content: "" } });
					line(first.value);
					for await (const step of source) line(step);
					controller.enqueue(encoder.encode("data: [DONE]\n\n"));
				} catch (error) {
					send({ error: { message: failure(asError(error)).message } });
				}
				controller.close();
			},
			async cancel() {
				await source.return(undefined);
			},
		});
		return new Response(body, {
			headers: {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
			},
		});
	} catch (error) {
		const { status, message, retryAfter } = failure(asError(error));
		return chatError(status, message, retryAfter);
	}
}
