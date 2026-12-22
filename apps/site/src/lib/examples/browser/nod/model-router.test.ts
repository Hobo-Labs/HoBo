import type { JsonValue } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import { modelId } from "./model-route.js";
import { modelRouter, offeredModels } from "./model-router.js";
import { type ModelConnection, parseRoute, routeId } from "./models.js";

const anthropic: ModelConnection = {
	tag: "anthropic",
	model: "claude-haiku-5-5",
	key: "example-key",
};
const at = (path: string, init?: RequestInit) =>
	new Request(`http://model.hobo.internal${path}`, init);

function setup(connections: ModelConnection[], reply?: () => Response) {
	const sent: { url: string; headers: Headers; body: string }[] = [];
	const harness: string[] = [];
	const route = modelRouter({
		choice: () => ({ connections }),
		generate: async (_turns, _max, onText) => onText("Here."),
		harness: async (id) => {
			harness.push(id);
			return new Response("from the harness");
		},
		fetcher: async (input, init) => {
			const request = new Request(input, init);
			sent.push({
				url: request.url,
				headers: request.headers,
				body: await request.text(),
			});
			return reply?.() ?? Response.json({ ok: true });
		},
	});
	return { route, sent, harness };
}

const chat = (model: string, extra = {}) =>
	at("/v1/chat/completions", {
		method: "POST",
		body: JSON.stringify({
			model,
			stream: true,
			messages: [{ role: "user", content: "Hello" }],
			...extra,
		}),
	});

const events = (...list: { type: string; [field: string]: JsonValue }[]) =>
	new Response(
		list
			.map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);

describe("Nod's models", () => {
	it("offers the built-in model, then each provider alone and through its harnesses", () => {
		expect(offeredModels([])).toEqual([modelId]);
		expect(offeredModels([anthropic])).toEqual([
			modelId,
			"anthropic/claude-haiku-5-5",
			"pi/anthropic/claude-haiku-5-5",
			"opencode/anthropic/claude-haiku-5-5",
		]);
		for (const id of offeredModels([
			{ tag: "vercel", model: "meta/llama-3.3-70b", key: "k" },
		]).slice(1)) {
			const route = parseRoute(id);
			expect(route && routeId(route)).toBe(id);
		}
		expect(parseRoute("fx/anthropic/claude-haiku-5-5")).toBeUndefined();
	});

	it("answers with the built-in model without a key or a request leaving the tab", async () => {
		const { route, sent } = setup([]);
		expect(await (await route(chat(modelId))).text()).toContain("Here.");
		expect(sent).toEqual([]);
		expect((await route(chat("anthropic/claude-haiku-5-5"))).status).toBe(401);
	});

	it("streams text and tool calls from a provider and adds the key in the tab", async () => {
		const { route, sent } = setup([anthropic], () =>
			events(
				{
					type: "message_start",
					message: {
						id: "m",
						type: "message",
						role: "assistant",
						content: [],
						model: anthropic.model,
						usage: { input_tokens: 4, output_tokens: 1 },
					},
				},
				{
					type: "content_block_start",
					index: 0,
					content_block: {
						type: "tool_use",
						id: "call-1",
						name: "remember",
						input: {},
					},
				},
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "input_json_delta", partial_json: '{"note":"hi"}' },
				},
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: "tool_use" },
					usage: { output_tokens: 3 },
				},
				{ type: "message_stop" },
			),
		);
		const response = await route(
			chat("anthropic/claude-haiku-5-5", {
				tools: [
					{
						type: "function",
						function: {
							name: "remember",
							parameters: {
								type: "object",
								properties: { note: { type: "string" } },
							},
						},
					},
				],
			}),
		);
		const text = await response.text();
		expect(text).toContain('"name":"remember"');
		expect(text).toContain('"finish_reason":"tool_calls"');
		expect(sent).toHaveLength(1);
		expect(sent[0]?.url).toBe("https://api.anthropic.com/v1/messages");
		expect(sent[0]?.headers.get("x-api-key")).toBe("example-key");
		expect(sent[0]?.headers.get("user-agent")).toBeNull();
	});

	it("passes a provider's refusal on with its status", async () => {
		const { route } = setup([anthropic], () =>
			Response.json(
				{
					type: "error",
					error: { type: "authentication_error", message: "invalid x-api-key" },
				},
				{ status: 401 },
			),
		);
		const response = await route(chat("anthropic/claude-haiku-5-5"));
		expect(response.status).toBe(401);
		expect(await response.text()).toContain("invalid x-api-key");
	});

	it("hands turns that offer tools to the harness and answers small requests directly", async () => {
		const { route, harness, sent } = setup([anthropic]);
		const model = "pi/anthropic/claude-haiku-5-5";
		await route(chat(model));
		expect(harness).toEqual([]);
		expect(sent).toHaveLength(1);
		const parameters = { type: "object", properties: {} };
		const tools = [
			{ type: "function", function: { name: "read", parameters } },
		];
		await route(chat(model, { tools }));
		expect(harness).toEqual(["pi"]);
		expect(sent).toHaveLength(1);
	});
});

describe("harness requests to a provider", () => {
	const post = (path: string, model: string) =>
		at(`/to/${path}`, {
			method: "POST",
			headers: { "x-api-key": "placeholder", "x-extra": "1" },
			body: JSON.stringify({ model }),
		});

	it("replaces the placeholder key and drops headers it does not know", async () => {
		const { route, sent } = setup([anthropic]);
		await route(post("anthropic/v1/messages?beta=true", anthropic.model));
		expect(sent[0]?.url).toBe(
			"https://api.anthropic.com/v1/messages?beta=true",
		);
		expect(sent[0]?.headers.get("x-api-key")).toBe("example-key");
		expect(sent[0]?.headers.get("x-extra")).toBeNull();
	});

	it.each([
		[
			"a model the visitor did not choose",
			"anthropic/v1/messages",
			"other",
			403,
		],
		["another path", "anthropic/v1/files", anthropic.model, 404],
		["a climb out of the path", "anthropic/v1/messages/../files", "x", 404],
		["a provider without a key", "openai/v1/responses", "gpt-4.1", 401],
		["another host", "example.org/v1/messages", anthropic.model, 401],
	])("refuses %s", async (_name, path, model, status) => {
		const { route, sent } = setup([anthropic]);
		expect((await route(post(path, model))).status).toBe(status);
		expect(sent).toEqual([]);
	});
});
