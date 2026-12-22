import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";

export const modelHost = "model.hobo.internal";
export const modelId = "SmolLM2-135M-Instruct";
export const contextLength = 131072;

export type Turn = { role: "system" | "user" | "assistant"; content: string };
export type Generate = (
	turns: Turn[],
	maxTokens: number,
	onText: (text: string) => void,
	signal: AbortSignal,
) => Promise<void>;

const instructions =
	"You are Nod, a friendly assistant. Answer the user’s last message directly in one to three short sentences.";
const systemBudget = 1200;
const historyBudget = 4000;
const envelope = "Request data (JSON):\n";

type Delta = { role?: "assistant"; content?: string };

function text(content: JsonValue | undefined): string {
	if (isJsonString(content)) return content;
	if (!isJsonArray(content)) return "";
	return content
		.map((part) =>
			isJsonObject(part) && isJsonString(part.text) ? part.text : "",
		)
		.join("");
}

function request(content: string) {
	if (content.startsWith("Owner context.")) return "";
	const at = content.indexOf(envelope);
	if (at < 0) return content;
	const [line = ""] = content.slice(at + envelope.length).split("\n", 1);
	const { currentInstruction } = parseJsonObject(line);
	return isJsonString(currentInstruction) ? currentInstruction.trim() : "";
}

export function conversation(messages: JsonValue | undefined): Turn[] {
	if (!isJsonArray(messages)) throw new TypeError("messages must be a list");
	let system = instructions;
	const turns: Turn[] = [];
	for (const message of messages) {
		if (!isJsonObject(message)) continue;
		const role = message.role;
		const content = text(message.content).trim();
		if (!content) continue;
		if (role === "system" || role === "developer") {
			if (content.length <= systemBudget) system = content;
			continue;
		}
		if (role === "assistant") turns.push({ role: "assistant", content });
		else {
			const asked = request(content);
			if (asked) turns.push({ role: "user", content: asked });
		}
	}
	const kept: Turn[] = [];
	let used = 0;
	for (const turn of [...turns].reverse()) {
		used += turn.content.length;
		if (used > historyBudget && kept.length) break;
		kept.unshift({ ...turn, content: turn.content.slice(-historyBudget) });
	}
	while (kept[0]?.role === "assistant") kept.shift();
	return [{ role: "system", content: system }, ...kept];
}

function chunk(
	id: string,
	created: number,
	delta: Delta,
	finish: string | null,
) {
	return `data: ${JSON.stringify({
		id,
		object: "chat.completion.chunk",
		created,
		model: modelId,
		choices: [{ index: 0, delta, finish_reason: finish }],
	})}\n\n`;
}

export async function answerModelRequest(
	request: Request,
	generate: Generate,
): Promise<Response> {
	const path = new URL(request.url).pathname;
	if (request.method === "GET" && path === "/v1/models")
		return Response.json({
			object: "list",
			data: [
				{
					id: modelId,
					object: "model",
					owned_by: "browser",
					context_length: contextLength,
				},
			],
		});
	if (request.method !== "POST" || path !== "/v1/chat/completions")
		return new Response(null, { status: 404 });
	const body = parseJsonObject(await request.text());
	let turns: Turn[];
	try {
		turns = conversation(body.messages);
	} catch {
		return Response.json(
			{ error: { message: "Invalid request" } },
			{ status: 400 },
		);
	}
	if (!turns.some((turn) => turn.role === "user"))
		return Response.json(
			{ error: { message: "No user message" } },
			{ status: 400 },
		);
	const requested =
		[body.max_completion_tokens, body.max_tokens].find(isJsonNumber) ?? 256;
	const maxTokens = Math.max(1, Math.min(Math.floor(requested), 160));
	const id = `chatcmpl-${crypto.randomUUID()}`;
	const created = Math.floor(Date.now() / 1000);
	const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
	if (body.stream !== true) {
		let answer = "";
		await generate(
			turns,
			maxTokens,
			(piece) => {
				answer += piece;
			},
			request.signal,
		);
		return Response.json({
			id,
			object: "chat.completion",
			created,
			model: modelId,
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: answer.trim() },
					finish_reason: "stop",
				},
			],
			usage,
		});
	}
	const options = body.stream_options;
	const includeUsage = isJsonObject(options) && options.include_usage === true;
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (line: string) => controller.enqueue(encoder.encode(line));
			send(chunk(id, created, { role: "assistant", content: "" }, null));
			try {
				await generate(
					turns,
					maxTokens,
					(piece) => send(chunk(id, created, { content: piece }, null)),
					request.signal,
				);
				send(chunk(id, created, {}, "stop"));
				if (includeUsage)
					send(
						`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: modelId, choices: [], usage })}\n\n`,
					);
				send("data: [DONE]\n\n");
				controller.close();
			} catch (error) {
				controller.error(error);
			}
		},
	});
	return new Response(stream, {
		headers: {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
		},
	});
}
