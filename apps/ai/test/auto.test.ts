import type { JsonObject } from "@hobo/core/json";
import { expect, it, vi } from "vitest";
import { settings } from "../config/index.js";
import { trials } from "../config/trials.js";
import { nativeModels } from "../core/catalog.js";
import { runGateway } from "../core/index.js";
import { planQuestion } from "../core/policy.js";
import { classifyTask } from "../core/task.js";
import { gateway } from "../platform/gateway.js";

const models = [
	"openai/gpt-4.1-nano",
	"openai/gpt-4.1-mini",
	"anthropic/claude-haiku-5-5",
	"anthropic/claude-sonnet-5-5",
];
const auto = { preference: "auto", cents: 5 } as const;
const patch = "Implement a TypeScript function that sorts dates.";
const proof = "Prove linearizability of the distributed consensus protocol.";
const plan = (prompt: string, cents = 5) =>
	planQuestion({ ...auto, prompt, cents }, nativeModels);
it.each([
	["What is Japan’s capital?", "light", "knowledge", "gpt-4.1-nano"],
	["Extract the city from this address", "light", "transform", "gpt-4.1-nano"],
	[patch, "standard", "code", "gpt-4.1-mini"],
	[
		"Debug the race condition in this API",
		"advanced",
		"code",
		"claude-sonnet-5-5",
	],
	[proof, "frontier", "code", "claude-sonnet-5-5"],
	[
		"Prove that every tree is bipartite",
		"frontier",
		"math",
		"claude-sonnet-5-5",
	],
])("rates %s before selecting a model", (prompt, tier, category, id) => {
	expect(classifyTask(prompt)).toMatchObject({ tier, category });
	expect(plan(prompt).chosen?.id).toBe(id);
});

it("chooses the higher token price when its cost per success is lower", () => {
	const { routes, chosen } = plan(patch);
	const nano = routes.find((r) => r.id === "gpt-4.1-nano");
	expect(nano?.estimate?.qualified).toBe(true);
	expect(chosen?.estimate?.evidence.name).toContain("Aider");
	expect(chosen?.maxCents).toBeGreaterThan(nano?.maxCents ?? Infinity);
	expect(chosen?.estimate?.perSuccessCents).toBeLessThan(
		nano?.estimate?.perSuccessCents ?? 0,
	);
	expect(plan(patch, 0.02).chosen?.id).toBe("gpt-4.1-nano");
});

it("will not downgrade frontier work or bill a second guess", async () => {
	const send = vi.fn();
	await expect(
		runGateway(
			{
				...auto,
				prompt: proof,
				cents: 0.2,
				keys: { anthropic: "a", openai: "b" },
			},
			send,
		),
	).rejects.toThrow("No qualified model");
	expect(send).not.toHaveBeenCalled();
});
it("uses measured output per attempt including failures and never mixes trial cohorts", () => {
	const row = {
		category: "code",
		tier: "standard",
		attempts: 100,
		passed: 90,
		model: models[0],
		outputTokens: 24000,
	};
	const parse = (rows: unknown[]) =>
		trials(JSON.stringify(rows), new Set(models));
	expect(() => parse([row, row])).toThrow();
	expect(() => parse([{ ...row, passed: 101 }])).toThrow();
	const measured = parse([
		row,
		{ ...row, model: models[1], outputTokens: 1200 },
	]);
	const result = planQuestion(
		{ ...auto, prompt: patch },
		nativeModels,
		measured,
	);
	expect(result.routes).toHaveLength(2);
	expect(result.chosen?.id).toBe("gpt-4.1-mini");
	expect(result.chosen?.estimate?.expectedOutput).toBe(12);
	expect(result.chosen?.estimate?.perSuccessCents).toBeCloseTo(
		(result.chosen?.estimate?.attemptCents ?? 0) / 0.9,
		10,
	);
	expect(
		planQuestion(
			{ ...auto, prompt: patch },
			nativeModels,
			parse([{ ...row, passed: 0 }]),
		).chosen,
	).toBeUndefined();
});

const host = async (send: typeof fetch) =>
	gateway(
		await settings(
			{ HOBO_AI_MODELS: models.join(","), HOBO_AI_DATABASE: ":memory:" },
			{
				async resolve(ref) {
					return { token: ref.slice(8) };
				},
			},
		),
		send,
	);
const request = (path: string, body: JsonObject) =>
	new Request("http://localhost" + path, {
		method: "POST",
		headers: { authorization: "Bearer HOBO_AI_TOKEN" },
		body: JSON.stringify(body),
	});
it("uses all configured models on quote and sends only the winning attempt on run", async () => {
	const posts: Request[] = [];
	const handle = await host(async (url, init) => {
		posts.push(new Request(url, init));
		return Response.json({
			model: "gpt-4.1-mini",
			choices: [{ message: { content: "done" } }],
			usage: { prompt_tokens: 10, completion_tokens: 5 },
		});
	});
	try {
		const input = { ...auto, prompt: patch };
		expect(await (await handle(request("/quote", input))).json()).toMatchObject(
			{ model: "gpt-4.1-mini", plan: { task: { tier: "standard" } } },
		);
		expect(await (await handle(request("/run", input))).json()).toMatchObject({
			model: "gpt-4.1-mini",
			task: { category: "code" },
			estimate: { evidence: { percent: 31.6 } },
		});
		expect(posts).toHaveLength(1);
		expect(await posts[0]?.json()).toMatchObject({
			max_completion_tokens: 256,
			model: "gpt-4.1-mini",
		});
	} finally {
		handle.close();
	}
});

it("respects chat allowlists, context and budgets before dispatch", async () => {
	const posts: Request[] = [];
	const handle = await host(async (url, init) => {
		posts.push(new Request(url, init));
		const events = [
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { id: "msg_1", type: "message", role: "assistant", content: [] },
			},
			{
				type: "response.output_text.delta",
				item_id: "msg_1",
				output_index: 0,
				delta: "ok",
			},
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { id: "msg_1", type: "message", role: "assistant", content: [] },
			},
			{
				type: "response.completed",
				response: {
					usage: { input_tokens: 20, output_tokens: 1, total_tokens: 21 },
				},
			},
		];
		return new Response(
			events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""),
			{ headers: { "content-type": "text/event-stream" } },
		);
	});
	const chat = (content: string, budgetCents: number, only = ["openai"]) =>
		handle(
			request("/v1/chat/completions", {
				model: "hobo/auto",
				messages: [
					{ role: "user", content },
					{ role: "user", content: "go ahead" },
				],
				providerOptions: { gateway: { budgetCents, only } },
			}),
		);
	try {
		expect((await chat(proof, 5)).status).toBe(400);
		expect((await chat(patch, 0)).status).toBe(400);
		const reply = await chat(patch, 2);
		expect(reply.status).toBe(200);
		expect(reply.headers.get("x-hobo-tier")).toBe("standard");
		expect(reply.headers.get("x-hobo-model")).toBe("openai/gpt-4.1-mini");
		expect(posts).toHaveLength(1);
	} finally {
		handle.close();
	}
});

it("ignores missing evidence, short context and insufficient output limits", () => {
	const request = { ...auto, prompt: patch };
	for (const change of [{ maxOutput: 128 }, { context: 400 }])
		expect(
			planQuestion(
				request,
				nativeModels.map((m) => ({ ...m, ...change })),
			).chosen,
		).toBeUndefined();
	const unknown = { tag: "openai", id: "unmeasured" };
	expect(
		planQuestion({ ...request, policy: { routes: [unknown] } }, [
			{
				...unknown,
				provider: "OpenAI",
				name: "Unknown",
				input: "0",
				output: "0",
			},
		]).chosen,
	).toBeUndefined();
});

it("prices the full trial output without rounding up every attempt", () => {
	const [offer] = nativeModels;
	if (!offer) throw Error("Missing offer");
	const model = offer.tag + "/" + offer.id;
	const result = planQuestion(
		{
			...auto,
			prompt: patch,
			policy: { routes: [{ tag: offer.tag, id: offer.id }] },
		},
		[offer],
		[
			{
				model,
				category: "code",
				tier: "standard",
				attempts: 20,
				passed: 16,
				outputTokens: 21,
			},
		],
	);
	const estimate = result.chosen?.estimate;
	if (!estimate) throw Error("Missing estimate");
	const total =
		(20 * estimate.estimatedInput * Number(offer.input) +
			21 * Number(offer.output)) /
		10000;
	expect(estimate.attemptCents).toBeCloseTo(total / 20, 12);
	expect(estimate.perSuccessCents).toBeCloseTo(total / 16, 12);
});

it("rejects task trials for a reranker even when it is configured", async () => {
	const model = "cohere/rerank-v3.5";
	await expect(
		settings(
			{
				HOBO_AI_MODELS: models[0] + "," + model,
				HOBO_AI_DATABASE: ":memory:",
				HOBO_AI_TASK_TRIALS: JSON.stringify([
					{
						model,
						category: "code",
						tier: "standard",
						attempts: 20,
						passed: 16,
						outputTokens: 21,
					},
				]),
			},
			{
				async resolve(ref) {
					return { token: ref.slice(8) };
				},
			},
		),
	).rejects.toThrow("Invalid task trial");
});
