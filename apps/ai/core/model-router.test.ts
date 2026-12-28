import type { JsonObject, JsonValue } from "@hobo/core/json";
import { describe, expect, it, vi } from "vitest";
import { defaultRoutes, planInference, savedRoutes } from "./model-plan.js";
import { type Generate, modelId } from "./model-route.js";
import { modelRouter } from "./model-router.js";
import type { InferenceRoute, ModelConnection, ModelReport } from "./models.js";

const anthropic: ModelConnection = {
	tag: "anthropic",
	model: "claude-haiku-5-5",
	key: "example-key",
};
const at = (path: string, init?: RequestInit) =>
	new Request(`http://model.hobo.internal${path}`, init);

function setup(
	routes: InferenceRoute[],
	reply?: (url: string, body: string) => Response | Promise<Response>,
	generate: Generate = async (_turns, _max, onText) => onText("Here."),
) {
	const sent: { url: string; headers: Headers; body: string }[] = [];
	const harness: string[] = [];
	const reports: ModelReport[] = [];
	const route = modelRouter({
		routes: () => routes,
		generate,
		report: (report) => reports.push(report),
		harness: async (id, body) => {
			harness.push(`${id} ${JSON.parse(body).model}`);
			return new Response("from the harness");
		},
		fetcher: async (input, init) => {
			const request = new Request(input, init);
			const body = await request.text();
			sent.push({ url: request.url, headers: request.headers, body });
			return reply?.(request.url, body) ?? Response.json({ ok: true });
		},
	});
	return { route, sent, harness, reports };
}

const tools = [
	{
		type: "function",
		function: { name: "read", parameters: { type: "object", properties: {} } },
	},
];
const chat = (extra = {}) =>
	at("/v1/chat/completions", {
		method: "POST",
		body: JSON.stringify({
			model: modelId,
			stream: true,
			messages: [{ role: "user", content: "Hello" }],
			tools,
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

const stream = (delta: JsonValue, finish: string | null = null) =>
	new Response(
		`data: ${JSON.stringify({ id: "c", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);

describe("HoBo AI", () => {
	it("shows Nod one model and routes behind it", async () => {
		const { route } = setup(defaultRoutes);
		const { data } = await (await route(at("/v1/models"))).json();
		expect(data).toHaveLength(1);
		expect(data[0].id).toBe(modelId);
	});

	it("answers from a free provider with no key", async () => {
		const { route, sent, reports } = setup(defaultRoutes, () =>
			stream({ content: "Tokyo" }),
		);
		expect(await (await route(chat())).text()).toContain("Tokyo");
		expect(sent.map(({ url }) => url)).toEqual([
			"https://api.kilo.ai/api/gateway/chat/completions",
		]);
		expect(sent[0]?.headers.get("authorization")).toBeNull();
		expect(reports).toEqual([
			{ answered: "kilo", answers: { kilo: 1 }, busy: [] },
		]);
	});

	it("moves on when a provider refuses, and ends in this browser", async () => {
		const { route, sent, reports } = setup(defaultRoutes, () =>
			Response.json({ error: { message: "slow down" } }, { status: 429 }),
		);
		expect(await (await route(chat())).text()).toContain("Here.");
		expect(sent.map(({ url }) => new URL(url).hostname)).toEqual([
			"api.kilo.ai",
			"api.kilo.ai",
		]);
		expect(sent.map(({ body }) => JSON.parse(body).model)).toEqual([
			"kilo-auto/free",
			"nvidia/nemotron-3-ultra-550b-a55b:free",
		]);
		expect(reports).toEqual([
			{
				answered: "browser",
				answers: { browser: 1 },
				busy: ["kilo", "openrouter"],
			},
		]);
	});

	it("goes to OpenRouter itself once the visitor signs in", async () => {
		const { route, sent } = setup(
			[
				{
					tag: "openrouter",
					model: "nvidia/nemotron-3-ultra-550b-a55b:free",
					key: "example-key",
				},
			],
			() => stream({ content: "Tokyo" }),
		);
		expect(await (await route(chat())).text()).toContain("Tokyo");
		expect(sent[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
		expect(sent[0]?.headers.get("authorization")).toBe("Bearer example-key");
	});

	it("keeps free models and drops charged ones when only free is allowed", () => {
		const plan = (connection: ModelConnection) =>
			planInference({
				rule: "free",
				off: new Set(),
				connections: new Map([[connection.tag, connection]]),
			}).map((item) => (item.tag === "browser" ? item.tag : item.model));
		expect(plan(anthropic)).toEqual([
			"kilo-auto/free",
			"nvidia/nemotron-3-ultra-550b-a55b:free",
			"browser",
		]);
		expect(
			plan({ tag: "vercel", model: "gift", key: "k", free: true }),
		).toContain("gift");
		expect(
			plan({ tag: "openrouter", model: "paid", key: "k", free: false }),
		).toEqual([
			"kilo-auto/free",
			"nvidia/nemotron-3-ultra-550b-a55b:free",
			"browser",
		]);
	});

	it("moves on from an empty reply", async () => {
		const { route, reports } = setup(defaultRoutes, () => stream({}, "stop"));
		expect(await (await route(chat())).text()).toContain("Here.");
		expect(reports).toEqual([
			{
				answered: "browser",
				answers: { browser: 1 },
				busy: ["kilo", "openrouter"],
			},
		]);
	});

	it("sends nothing out when chats stay on this device", async () => {
		const { route, sent } = setup(savedRoutes("ai=private"));
		expect(await (await route(chat())).text()).toContain("Here.");
		expect(sent).toEqual([]);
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
			chat({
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
		const response = await route(chat());
		expect(response.status).toBe(401);
		expect(await response.text()).toContain("invalid x-api-key");
	});

	it("hands turns that offer tools to the harness and answers small requests directly", async () => {
		const { route, harness, sent } = setup([{ ...anthropic, harness: "pi" }]);
		await route(chat({ tools: [] }));
		expect(harness).toEqual([]);
		expect(sent).toHaveLength(1);
		await route(chat());
		expect(harness).toEqual(["pi pi/anthropic/claude-haiku-5-5"]);
		expect(sent).toHaveLength(1);
	});
});

describe("HoBo AI's rotation", () => {
	const keyed: ModelConnection = {
		tag: "openai",
		model: "mine",
		key: "local",
		endpoint: "http://localhost:1234/v1/chat/completions",
	};
	const say = (content: string) => ({
		messages: [{ role: "user", content }],
	});
	const answeredBy = (reports: ModelReport[]) =>
		reports.map(({ answered }) => answered);

	it("shares chats across every ready target, keyed or not", async () => {
		const routes = planInference({
			rule: "all",
			off: new Set(),
			connections: new Map([[keyed.tag, keyed]]),
		});
		const { route, reports } = setup(routes, () => stream({ content: "Hi" }));
		for (let i = 0; i < 8; i++) await route(chat(say(`Chat ${i}`)));
		expect(answeredBy(reports)).toEqual([
			"kilo",
			"openrouter",
			"openai",
			"browser",
			"kilo",
			"openrouter",
			"openai",
			"browser",
		]);
		expect(reports.at(-1)?.answers).toEqual({
			kilo: 2,
			openrouter: 2,
			openai: 2,
			browser: 2,
		});
	});

	it("adds a target to the rotation while Nod runs", async () => {
		const routes = [...defaultRoutes];
		const { route, reports } = setup(routes, () => stream({ content: "Hi" }));
		for (let i = 0; i < 4; i++) await route(chat(say(`Chat ${i}`)));
		routes.push(keyed);
		for (let i = 4; i < 8; i++) await route(chat(say(`Chat ${i}`)));
		expect(answeredBy(reports).slice(4)).toEqual([
			"openai",
			"openrouter",
			"browser",
			"kilo",
		]);
	});

	it("keeps the steps of one turn on the model that started it", async () => {
		const { route, reports } = setup(defaultRoutes, () =>
			stream({ content: "Hi" }),
		);
		const step = [
			...say("Look it up").messages,
			{
				role: "assistant",
				tool_calls: [
					{
						id: "call-1",
						type: "function",
						function: { name: "read", arguments: "{}" },
					},
				],
			},
			{ role: "tool", tool_call_id: "call-1", content: "42" },
		];
		await route(chat(say("Look it up")));
		await route(chat({ messages: step }));
		await route(chat(say("Next")));
		expect(answeredBy(reports)).toEqual(["kilo", "kilo", "openrouter"]);
		expect(reports.at(-1)?.answers).toEqual({ kilo: 1, openrouter: 1 });
	});

	it("rests a busy target for as long as it asks, then brings it back", async () => {
		vi.useFakeTimers();
		try {
			let busy = true;
			const { route, reports } = setup(defaultRoutes, (_url, body) =>
				busy && JSON.parse(body).model === "kilo-auto/free"
					? Response.json(
							{ error: { message: "slow down" } },
							{ status: 429, headers: { "retry-after": "120" } },
						)
					: stream({ content: "Hi" }),
			);
			for (let i = 0; i < 4; i++) await route(chat(say(`Chat ${i}`)));
			expect(answeredBy(reports)).toEqual([
				"openrouter",
				"browser",
				"openrouter",
				"browser",
			]);
			expect(reports.map((report) => report.busy)).toEqual(
				Array(4).fill(["kilo"]),
			);
			busy = false;
			vi.advanceTimersByTime(121_000);
			await route(chat(say("Later")));
			expect(reports.at(-1)).toMatchObject({ answered: "kilo", busy: [] });
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not rest a target that rejects one request as invalid", async () => {
		const { route, reports } = setup(defaultRoutes, (_url, body) =>
			body.includes("Too long")
				? Response.json({ error: { message: "too long" } }, { status: 400 })
				: stream({ content: "Hi" }),
		);
		await route(chat(say("Too long")));
		await route(chat(say("Short")));
		expect(answeredBy(reports)).toEqual(["browser", "kilo"]);
	});

	it("moves on when this browser's model fails before it answers", async () => {
		const { route, reports } = setup(
			[{ tag: "browser" }, ...defaultRoutes.slice(0, 1)],
			() => stream({ content: "Tokyo" }),
			async () => {
				throw new Error("The in-tab model could not load.");
			},
		);
		expect(await (await route(chat())).text()).toContain("Tokyo");
		expect(reports).toEqual([
			{ answered: "kilo", answers: { kilo: 1 }, busy: ["browser"] },
		]);
	});

	it("rotates background requests apart from chats and saves this browser for last", async () => {
		const { route, sent, reports } = setup(defaultRoutes, () =>
			stream({ content: "Hi" }),
		);
		for (let i = 0; i < 3; i++) {
			await route(chat(say(`Chat ${i}`)));
			await route(chat({ ...say(`Note ${i}`), tools: undefined }));
		}
		expect(answeredBy(reports)).toEqual(["kilo", "openrouter", "browser"]);
		expect(sent.map(({ body }) => JSON.parse(body).model)).toEqual([
			"kilo-auto/free",
			"kilo-auto/free",
			"nvidia/nemotron-3-ultra-550b-a55b:free",
			"nvidia/nemotron-3-ultra-550b-a55b:free",
			"kilo-auto/free",
		]);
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

	it("spends a key only on the model the visitor chose", async () => {
		const ask = async (
			connection: ModelConnection,
			path: string,
			body: JsonValue,
			model?: string,
		) => {
			const { route, sent } = setup([connection]);
			const headers = new Headers();
			if (model) headers.set("ai-language-model-id", model);
			const init = { method: "POST", body: JSON.stringify(body), headers };
			const { status } = await route(at(`/to/${path}`, init));
			return [status, sent.length];
		};
		const small = "claude-haiku-5-5";
		const large = "claude-opus-5-5";
		const messages = "anthropic/v1/messages";
		const passed = [200, 1];
		const stopped = [403, 0];
		expect(await ask(anthropic, messages, { model: large }, small)).toEqual(
			stopped,
		);
		expect(
			await ask(anthropic, messages, {
				model: small,
				messages: [{ role: "user", content: "x", model: large }],
				tools: [{ name: "pick", input_schema: { model: { type: "string" } } }],
			}),
		).toEqual(passed);
		const openrouter: ModelConnection = {
			tag: "openrouter",
			model: "small",
			key: "k",
		};
		expect(
			await ask(openrouter, "openrouter/api/v1/chat/completions", {
				model: "small",
				models: ["small", "large"],
			}),
		).toEqual(stopped);
		const extras: JsonObject[] = [
			{ tools: [{ type: "openrouter:fusion" }] },
			{ tools: [{ type: "image", parameters: { model: "large" } }] },
			{ plugins: [{ id: "web" }] },
		];
		for (const extra of extras)
			expect(
				await ask(openrouter, "openrouter/api/v1/chat/completions", {
					model: "small",
					...extra,
				}),
			).toEqual(stopped);
		expect(
			await ask(openrouter, "openrouter/api/v1/chat/completions", {
				model: "small",
				tools: [
					{
						type: "function",
						function: {
							name: "pick",
							parameters: { properties: { model: { default: "x" } } },
						},
					},
				],
			}),
		).toEqual(passed);
		const vercel: ModelConnection = { tag: "vercel", model: "small", key: "k" };
		const language = "vercel/v4/ai/language-model";
		expect(await ask(vercel, language, { prompt: [] }, "small")).toEqual(
			passed,
		);
		expect(await ask(vercel, language, { model: "small" })).toEqual(stopped);
		expect(
			await ask(
				vercel,
				language,
				{ providerOptions: { gateway: { models: ["large"] } } },
				"small",
			),
		).toEqual(stopped);
	});

	it("sends no key to a local server that needs none", async () => {
		const { route, sent } = setup([
			{
				tag: "openai",
				model: "mine",
				key: "local",
				endpoint: "http://localhost:1234/v1/chat/completions",
			},
		]);
		await route(chat());
		expect(sent[0]?.url).toBe("http://localhost:1234/v1/chat/completions");
		expect(sent[0]?.headers.get("authorization")).toBeNull();
	});

	it("moves on from an empty reply that is not streamed", async () => {
		const { route, reports } = setup(defaultRoutes, () => stream({}, "stop"));
		const reply = await route(chat({ stream: false }));
		expect(await reply.text()).toContain("Here.");
		expect(reports).toEqual([
			{
				answered: "browser",
				answers: { browser: 1 },
				busy: ["kilo", "openrouter"],
			},
		]);
	});

	it("waits for a slow reply that keeps coming, and leaves one that stalls", async () => {
		vi.useFakeTimers();
		try {
			const line = (content: string, finish: string | null) =>
				new TextEncoder().encode(
					`data: ${JSON.stringify({ id: "c", created: 1, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`,
				);
			const slowly = (parts: string[], stalls: boolean) => () =>
				new Response(
					new ReadableStream({
						async start(controller) {
							for (const [i, part] of parts.entries()) {
								await new Promise((done) => setTimeout(done, 40_000));
								const last = !stalls && i === parts.length - 1;
								controller.enqueue(line(part, last ? "stop" : null));
							}
							if (!stalls) controller.close();
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				);
			const ask = async (parts: string[], stalls: boolean) => {
				const { route } = setup(defaultRoutes, slowly(parts, stalls));
				const reply = route(chat({ stream: false }));
				await vi.advanceTimersByTimeAsync(400_000);
				return (await reply).text();
			};
			expect(await ask(["To", "ky", "o"], false)).toContain("Tokyo");
			expect(await ask(["To"], true)).toContain("Here.");
		} finally {
			vi.useRealTimers();
		}
	});
});
