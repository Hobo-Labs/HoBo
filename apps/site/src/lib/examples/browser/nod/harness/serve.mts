import { mkdir } from "node:fs/promises";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout } from "node:timers/promises";
import type { HarnessV2 } from "@ai-sdk/harness";
import { HarnessAgent } from "@ai-sdk/harness/agent";
import {
	type ChatCall,
	chatError,
	readChat,
	writeChat,
} from "@hobo/ai/chat-wire";
import {
	type HarnessId,
	harnesses,
	type ModelRoute,
	modelHost,
	type ProviderTag,
	parseRoute,
} from "@hobo/ai/models";
import { parseJsonObject } from "@hobo/core/json";
import { guardLoopbackRequests } from "@hobo/core/loopback";
import type { ModelMessage, TextStreamPart, ToolSet } from "ai";
import { linuxSandbox } from "./sandbox.mjs";

const toolPrefix = "nod_";
const placeholder = "added-by-the-browser-tab";
const relay = process.env.HOBO_MODEL_RELAY ?? `http://${modelHost}/to`;
const waitingLimit = 8;
const startingMs = 120_000;

type Agent = HarnessAgent<HarnessV2>;
type HarnessFor = (route: ModelRoute) => HarnessV2;
type Turn = {
	agent: Agent;
	session: Awaited<ReturnType<Agent["createSession"]>>;
};
const waiting = new Map<string, Turn>();

function authentication(tag: Exclude<ProviderTag, "kilo">, harness: HarnessId) {
	const base = `${relay}/${tag}`;
	switch (tag) {
		case "vercel":
			return {
				mode: "ai-gateway" as const,
				env: { AI_GATEWAY_API_KEY: placeholder, AI_GATEWAY_BASE_URL: base },
			};
		case "anthropic":
			return {
				mode: "direct" as const,
				provider: tag,
				env: {
					ANTHROPIC_API_KEY: placeholder,
					ANTHROPIC_BASE_URL: harness === "opencode" ? `${base}/v1` : base,
				},
			};
		case "openai":
			return {
				mode: "direct" as const,
				provider: tag,
				env: { OPENAI_API_KEY: placeholder, OPENAI_BASE_URL: `${base}/v1` },
			};
		case "openrouter":
			return {
				mode: "direct" as const,
				provider: tag,
				env: {
					OPENROUTER_API_KEY: placeholder,
					OPENROUTER_BASE_URL: `${base}/api/v1`,
				},
			};
	}
}

const named = (tools: ToolSet): ToolSet =>
	Object.fromEntries(
		Object.entries(tools).map(([name, tool]) => [toolPrefix + name, tool]),
	);

function readable(message: ModelMessage) {
	const { role, content } = message;
	if (!Array.isArray(content)) return `${role}: ${content}`;
	const lines = content.map((part) => {
		if (part.type === "text") return part.text;
		if (part.type === "tool-call")
			return `[used ${part.toolName} with ${JSON.stringify(part.input)}]`;
		if (part.type === "tool-result") return JSON.stringify(part.output);
		return `[${part.type}]`;
	});
	return `${role}: ${lines.join("\n")}`;
}

export function opening(messages: ModelMessage[]): ModelMessage {
	const last = messages.at(-1);
	const fresh = last?.role === "user" ? last : undefined;
	const earlier = fresh ? messages.slice(0, -1) : messages;
	const asked = fresh?.content ?? "Continue from the last tool result.";
	if (!earlier.length) return { role: "user", content: asked };
	const history = `Earlier in this conversation:\n${earlier.map(readable).join("\n\n")}\n\nAnswer this message:`;
	return {
		role: "user",
		content: [
			{ type: "text", text: history },
			...(Array.isArray(asked)
				? asked
				: [{ type: "text" as const, text: asked }]),
		],
	};
}

function resume(messages: ModelMessage[]) {
	const last = messages.at(-1);
	if (last?.role !== "tool") return undefined;
	const results = last.content.flatMap((part) =>
		part.type === "tool-result" ? [part] : [],
	);
	const turn = waiting.get(results[0]?.toolCallId ?? "");
	if (!turn) return undefined;
	for (const { toolCallId } of results) waiting.delete(toolCallId);
	const answers: ModelMessage = {
		role: "tool",
		content: results.map((part) => ({
			...part,
			toolName: toolPrefix + part.toolName,
		})),
	};
	return { turn, messages: [answers] };
}

async function release(turn: Turn) {
	for (const [id, held] of waiting) if (held === turn) waiting.delete(id);
	return turn.agent.cancel({ session: turn.session }).then(
		() => true,
		() => false,
	);
}

async function halt(turn: Turn) {
	const until = Date.now() + startingMs;
	while (!(await release(turn)) && Date.now() < until) await setTimeout(250);
}

async function begin(
	harnessFor: HarnessFor,
	id: HarnessId,
	call: ChatCall,
	workspace: string,
) {
	const route = parseRoute(call.model);
	if (route?.harness !== id || route.tag === "kilo")
		throw new Error("This harness has no such model.");
	const sandboxSession = linuxSandbox(crypto.randomUUID(), workspace);
	const agent: Agent = new HarnessAgent({
		harness: harnessFor(route),
		getSandboxSession: async () => sandboxSession,
		model: route.model,
		auth: authentication(route.tag, id),
		instructions: `${call.instructions}\n\nTools described above are available here with the prefix ${toolPrefix}. Use them for anything that concerns the user's chats, files or schedule in Nod. Your other tools work on a private Linux workspace.`,
		tools: named(call.tools),
		inactiveTools: ["askUserQuestions"],
	});
	const session = await agent.createSession({ sandboxSession });
	return { agent, session };
}

async function* clientParts(
	turn: Turn,
	parts: AsyncIterable<TextStreamPart<ToolSet>>,
	abortSignal: AbortSignal,
): AsyncGenerator<TextStreamPart<ToolSet>> {
	let finished = false;
	try {
		for await (const part of parts) {
			if (part.type !== "tool-call") yield part;
			else if (part.toolName.startsWith(toolPrefix)) {
				waiting.set(part.toolCallId, turn);
				yield { ...part, toolName: part.toolName.slice(toolPrefix.length) };
			}
		}
		finished = true;
	} finally {
		if (abortSignal.aborted && !finished) void halt(turn);
		else if (!finished) await release(turn);
	}
	const held = [...new Set(waiting.values())];
	for (const stale of held.slice(0, -waitingLimit)) await release(stale);
}

async function answer(
	harnessFor: HarnessFor,
	id: HarnessId,
	workspace: string,
	body: string,
	abortSignal: AbortSignal,
) {
	const call = readChat(parseJsonObject(body));
	const continued = resume(call.messages);
	const turn =
		continued?.turn ?? (await begin(harnessFor, id, call, workspace));
	try {
		abortSignal.throwIfAborted();
		const { stream } = await turn.agent.stream({
			session: turn.session,
			messages: continued?.messages ?? [opening(call.messages)],
			abortSignal,
		});
		return await writeChat(call, clientParts(turn, stream, abortSignal));
	} catch (error) {
		await release(turn);
		throw error;
	}
}

async function text(request: IncomingMessage) {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8");
}

export async function serveHarness(id: HarnessId, harnessFor: HarnessFor) {
	const workspace =
		process.env.HOBO_HARNESS_WORKSPACE ?? join(homedir(), "harness");
	await mkdir(workspace, { recursive: true });
	const handler = async (
		request: IncomingMessage,
		response: ServerResponse,
	) => {
		if (request.method === "GET") {
			response.writeHead(204).end();
			return;
		}
		const closed = new AbortController();
		response.once("close", () => closed.abort());
		const reply = await text(request)
			.then((body) => answer(harnessFor, id, workspace, body, closed.signal))
			.catch((error) =>
				chatError(502, error instanceof Error ? error.message : String(error)),
			);
		response.writeHead(reply.status, Object.fromEntries(reply.headers));
		if (reply.body) Readable.fromWeb(reply.body).pipe(response);
		else response.end();
	};
	createServer(guardLoopbackRequests(handler)).listen(
		harnesses[id].port,
		"127.0.0.1",
	);
}
