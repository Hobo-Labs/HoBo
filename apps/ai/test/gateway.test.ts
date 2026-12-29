import type { JsonObject } from "@hobo/core/json";
import { describe, expect, it, vi } from "vitest";
import { settings } from "../config/index.js";
import { gateway } from "../platform/gateway.js";
import bindle from "../src/bindle.js";

const store = {
	HOBO_AI_TOKEN: "example-gateway",
	ANTHROPIC_API_KEY: "example-anthropic",
	OPENAI_API_KEY: "example-openai",
	OPENROUTER_API_KEY: "example-router",
};
const env = {
	HOBO_AI_DATABASE: ":memory:",
	HOBO_AI_MODELS: "openai/gpt-4.1-mini,openrouter/example/model",
};
const credentials = {
	async resolve(ref: string, scope: string) {
		expect(scope).toBe("hobo-ai");
		expect(ref).toMatch(/^owner:\/\//u);
		return {
			token:
				Object.entries(store).find(([name]) => name === ref.slice(8))?.[1] ??
				"",
		};
	},
};
const configured = (options = env) => settings(options, credentials);
const request = (
	path: string,
	body?: JsonObject,
	token = store.HOBO_AI_TOKEN,
) =>
	new Request("http://localhost" + path, {
		method: body ? "POST" : "GET",
		headers: { authorization: "Bearer " + token },
		body: body ? JSON.stringify(body) : null,
	});
const question = {
	prompt: "Name a fruit.",
	preference: "quality",
	cents: 1,
	policy: { routes: [{ tag: "openai", id: "gpt-4.1-mini" }] },
};
describe("HoBo AI host", () => {
	it("loads a named Bindle and validates credentials before accepting requests", async () => {
		expect(bindle.name).toBe("hobo-ai");
		expect((await configured()).port).toBe(4312);
		for (const change of [
			{ HOBO_AI_MODELS: "" },
			{ HOBO_AI_MODELS: "invalid" },
			{ HOBO_AI_MODELS: "openai/a,openai/a" },
			{ HOBO_AI_MODELS: "kilo/example" },
			{ PORT: "65536" },
		])
			await expect(configured({ ...env, ...change })).rejects.toThrow();
	});
	it("advertises only configured models to authenticated clients", async () => {
		const handle = gateway(await configured(), async () =>
			Response.json({ data: [] }),
		);
		expect(
			(await handle(request("/v1/models", undefined, "wrong"))).status,
		).toBe(401);
		const result = await handle(request("/v1/models"));
		expect(await result.json()).toMatchObject({
			data: [
				{ id: "hobo-ai" },
				{ id: "hobo/auto", owned_by: "hobo" },
				{
					id: "openai/gpt-4.1-mini",
					pricing: {
						input: "0.0000004",
						output: "0.0000016",
						input_cache_read: "0.0000001",
					},
				},
				{ id: "openrouter/example/model" },
			],
		});
	});
	it("rejects unsupported operations, models and destination overrides before dispatch", async () => {
		const send = vi.fn();
		const handle = gateway(await configured(), send);
		expect((await handle(request("/to/openai/v1/responses", {}))).status).toBe(
			404,
		);
		expect(
			(await handle(request("/v1/chat/completions", { model: "openai/other" })))
				.status,
		).toBe(403);
		expect(
			(await handle(request("/run", { ...question, endpoints: {} }))).status,
		).toBe(400);
		expect(
			(await handle(request("/run", { ...question, cents: 0 }))).status,
		).toBe(400);
		expect((await handle(request("/quote", question))).status).toBe(200);
		expect(send).not.toHaveBeenCalled();
	});
	it("returns attempts and usage for budgeted questions", async () => {
		const handle = gateway(await configured(), async (url, init) => {
			const req = new Request(url, init);
			expect(req.headers.get("authorization")).toBe("Bearer example-openai");
			return Response.json({
				model: "gpt-4.1-mini",
				choices: [{ message: { content: "Pear" } }],
				usage: { prompt_tokens: 10, completion_tokens: 2 },
			});
		});
		const result = await handle(request("/run", question));
		expect(await result.json()).toMatchObject({
			answer: "Pear",
			tokens: { input: 10, output: 2 },
			attempts: [{ status: 200 }],
		});
	});
	it("streams the pinned chat model with only its own credentials", async () => {
		const sent: Request[] = [];
		const handle = gateway(await configured(), async (url, init) => {
			if (String(url).endsWith("/models")) return Response.json({ data: [] });
			sent.push(new Request(url, init));
			const chunk = {
				id: "c",
				created: 1,
				model: "example/model",
				choices: [
					{ index: 0, delta: { content: "Pear" }, finish_reason: "stop" },
				],
			};
			return new Response(
				"data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		const result = await handle(
			request("/v1/chat/completions", {
				model: "openrouter/example/model",
				messages: [{ role: "user", content: "Hello" }],
				stream: true,
			}),
		);
		expect(result.status).toBe(200);
		expect(await result.text()).toContain("Pear");
		expect(sent).toHaveLength(1);
		expect(sent[0]?.headers.get("authorization")).toBe("Bearer example-router");
		expect(await sent[0]?.json()).toMatchObject({ model: "example/model" });
	});
	it("passes native Responses requests only to the selected provider", async () => {
		const handle = gateway(await configured(), async (url, init) => {
			const req = new Request(url, init);
			expect(req.url).toBe("https://api.openai.com/v1/responses");
			expect(await req.json()).toEqual({ model: "gpt-4.1-mini", input: "hi" });
			return Response.json({ id: "response" });
		});
		const result = await handle(
			request("/v1/responses", { model: "openai/gpt-4.1-mini", input: "hi" }),
		);
		expect(await result.json()).toEqual({ id: "response" });
	});
});

describe("Gateway provider options", () => {
	const messages = [{ role: "user", content: "Hello" }];
	it("limits routing to the named providers and fails closed on an empty selection", async () => {
		const send = vi.fn();
		const handle = gateway(await configured(), send);
		for (const only of [[], ["anthropic"], ["openai"]]) {
			const result = await handle(
				request("/v1/chat/completions", {
					messages,
					model: "openrouter/example/model",
					providerOptions: { gateway: { only } },
				}),
			);
			expect(result.status).toBe(400);
		}
		expect(send).not.toHaveBeenCalled();
	});
	it.each([
		["hobo-ai", { order: ["openai", "openrouter"] }],
		["openai/gpt-4.1-mini", { models: ["openrouter/example/model"] }],
	] satisfies [string, JsonObject][])(
		"tries eligible models in order for %s",
		async (model, rules) => {
			const sent: string[] = [];
			const handle = gateway(await configured(), async (url, init) => {
				const req = new Request(url, init);
				if (req.method === "GET") return Response.json({ data: [] });
				sent.push(new URL(req.url).host);
				if (sent.length === 1)
					return Response.json({ error: { message: "busy" } }, { status: 429 });
				const chunk = {
					id: "c",
					created: 1,
					model: "example/model",
					choices: [
						{ index: 0, delta: { content: "Pear" }, finish_reason: "stop" },
					],
				};
				return new Response(
					"data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
					{ headers: { "content-type": "text/event-stream" } },
				);
			});
			const result = await handle(
				request("/v1/chat/completions", {
					model,
					messages,
					providerOptions: { gateway: rules },
				}),
			);
			expect(sent).toEqual(["api.openai.com", "openrouter.ai"]);
			if (model === "hobo-ai") {
				await handle(
					request("/v1/chat/completions", {
						model,
						messages,
						providerOptions: { gateway: { user: "alice", tags: ["demo"] } },
					}),
				);
				expect(sent).toEqual([
					"api.openai.com",
					"openrouter.ai",
					"openrouter.ai",
				]);
			}
			expect(result.headers.get("x-hobo-model")).toBe(
				"openrouter/example/model",
			);
			expect(await result.json()).toMatchObject({
				choices: [{ message: { content: "Pear" } }],
			});
		},
	);
});
it.each([
	["/v1/embeddings", "text-embedding-3-small"],
	["/v1/images/generations", "gpt-image-1"],
])(
	"allows additional models for %s without changing the chat default",
	async (path, model) => {
		const handle = gateway(
			await configured({
				...env,
				HOBO_AI_MODELS: "openai/gpt-4.1-mini,openai/" + model,
			}),
			async (url, init) => {
				expect(String(url)).toBe("https://api.openai.com" + path);
				expect(await new Request(url, init).json()).toMatchObject({ model });
				return Response.json({ data: [] });
			},
		);
		expect(
			(await handle(request(path, { model: "openai/" + model }))).status,
		).toBe(200);
		expect(
			await (
				await handle(
					request("/quote", {
						prompt: "Hello",
						preference: "quality",
						cents: 1,
					}),
				)
			).json(),
		).toMatchObject({ model: "gpt-4.1-mini" });
	},
);
it("forwards Messages with the configured Anthropic credential", async () => {
	const handle = gateway(
		await configured({
			...env,
			HOBO_AI_MODELS: "anthropic/example",
		}),
		async (url, init) => {
			const req = new Request(url, init);
			expect(req.url).toBe("https://api.anthropic.com/v1/messages");
			expect(req.headers.get("x-api-key")).toBe("example-anthropic");
			expect(req.headers.has("authorization")).toBe(false);
			return Response.json({ type: "message" });
		},
	);
	expect(
		(
			await handle(
				request("/v1/messages", {
					model: "anthropic/example",
					messages: [{ role: "user", content: "hello" }],
				}),
			)
		).status,
	).toBe(200);
});
it("uses the owner resolver even when the process has credentials", async () => {
	const values = {
		...env,
		HOBO_AI_TOKEN: "ignored",
		OPENAI_API_KEY: "ignored",
	};
	await expect(
		settings(values, {
			async resolve() {
				return {};
			},
		}),
	).rejects.toThrow("HOBO_AI_TOKEN");
	await expect(
		settings(values, {
			async resolve() {
				return { token: "reused" };
			},
		}),
	).rejects.toThrow("separate HOBO_AI_TOKEN");
});
