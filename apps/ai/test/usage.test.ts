import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "@hobo/core/json";
import { expect, it, vi } from "vitest";
import { settings } from "../config/index.js";
import { gateway } from "../platform/gateway.js";
import { ledger } from "../platform/ledger.js";
import { meter } from "../platform/meter.js";

const id = "openai/gpt-4.1-mini";
const env = {
	HOBO_AI_DATABASE: ":memory:",
	HOBO_AI_MODELS: id + ",openai/gpt-4.1",
	HOBO_AI_ACCOUNTS: JSON.stringify([
		{ name: "red", credits: 0.01, models: [id] },
		{ name: "blue", rpm: 1 },
	]),
};
const credentials = {
	async resolve(ref: string) {
		return { token: ref.slice(8) };
	},
};
const ask = {
	prompt: "Private question",
	preference: "quality",
	cents: 1,
	user: "alice",
	tags: ["support"],
};
function call(path: string, team = "red", body?: JsonObject) {
	return new Request("http://localhost" + path, {
		method: body ? "POST" : "GET",
		body: body ? JSON.stringify(body) : null,
		headers: { authorization: "Bearer HOBO_AI_TOKEN_" + team.toUpperCase() },
	});
}
function success() {
	return Response.json({
		model: "gpt-4.1-mini",
		choices: [{ message: { content: "Private answer" } }],
		usage: { prompt_tokens: 10, completion_tokens: 5 },
	});
}
it("reserves spend across connections, persists usage and isolates teams", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-usage-"));
	const config = await settings(
		{ ...env, HOBO_AI_DATABASE: join(dir, "usage.sqlite") },
		credentials,
	);
	const reply = Promise.withResolvers<Response>();
	const started = Promise.withResolvers<void>();
	const send = vi.fn(async () => {
		started.resolve();
		return reply.promise;
	});
	const first = gateway(config, send);
	const second = gateway(config, send);
	try {
		const pending = first(call("/run", "red", ask));
		await started.promise;
		expect((await second(call("/run", "red", ask))).status).toBe(402);
		expect(send).toHaveBeenCalledTimes(1);
		reply.resolve(success());
		const response = await pending;
		expect(response.status).toBe(200);
		const key = response.headers.get("x-generation-id");
		expect(key).toBeTruthy();
		first.close();
		const reopened = gateway(config, send);
		try {
			const lookup = "/v1/generation?id=" + key;
			const generation = await (await reopened(call(lookup))).json();
			expect(generation.data).toMatchObject({
				model: id,
				total_cost: 0.000012,
				cost_basis: "estimated",
				upstream_inference_cost: null,
				native_tokens_prompt: 10,
				native_tokens_completion: 5,
			});
			expect(JSON.stringify(generation)).not.toContain("Private");
			expect((await reopened(call(lookup, "blue"))).status).toBe(404);
			expect(await (await reopened(call("/v1/credits"))).json()).toMatchObject({
				total_used: "0.000012",
				reserved: "0.000000",
				balance: "0.009988",
			});
			const day = new Date().toISOString().slice(0, 10);
			const url = `/v1/report?start_date=${day}&end_date=${day}&group_by=tag&user_id=alice`;
			expect(await (await reopened(call(url))).json()).toMatchObject({
				results: [
					{
						tag: "support",
						estimated_cost: 0.000012,
						reported_cost: 0,
						request_count: 1,
						input_tokens: 10,
						output_tokens: 5,
					},
				],
			});
			expect(await (await reopened(call(url, "blue"))).json()).toEqual({
				results: [],
			});
			expect(
				(await reopened(call("/v1/models/openai/gpt-4.1/endpoints"))).status,
			).toBe(404);
		} finally {
			reopened.close();
		}
	} finally {
		second.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
it("enforces per-team RPM and refuses unbounded calls on funded accounts", async () => {
	const handle = gateway(await settings(env, credentials), async () =>
		success(),
	);
	try {
		expect(
			(
				await handle(
					call("/v1/chat/completions", "red", {
						model: id,
						messages: [{ role: "user", content: "Hi" }],
					}),
				)
			).status,
		).toBe(400);
		expect((await handle(call("/run", "blue", ask))).status).toBe(200);
		expect((await handle(call("/run", "blue", ask))).status).toBe(429);
		expect((await handle(call("/run", "red", ask))).status).toBe(200);
	} finally {
		handle.close();
	}
});
it("settles a fragmented streaming response only once and returns the generation ID in the chunks", async () => {
	const db = ledger(":memory:");
	const [account] = (await settings(env, credentials)).accounts;
	if (!account) throw Error("Missing account");
	const track = meter(db, account);
	const encoder = new TextEncoder();
	const body = new ReadableStream({
		start(controller) {
			for (const line of [
				'data: {"id":"original","usage":{"prompt_to',
				'kens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n',
			])
				controller.enqueue(encoder.encode(line));
			controller.close();
		},
	});
	const response = await track(
		"/v1/chat/completions",
		{ max_tokens: 10, stream: true },
		[id],
		async () =>
			new Response(body, { headers: { "content-type": "text/event-stream" } }),
	);
	expect(await response.text()).toContain(
		response.headers.get("x-generation-id"),
	);
	expect(
		await db.read(account, new URL("http://localhost/v1/credits"))?.json(),
	).toMatchObject({ total_used: "0.000012", reserved: "0.000000" });
	db.close();
});

it("scopes reranking credentials and accepts the native key header", async () => {
	const config = await settings(
		{ HOBO_AI_MODELS: "cohere/rerank-v3.5", HOBO_AI_DATABASE: ":memory:" },
		credentials,
	);
	const handle = gateway(config, async (url, init) => {
		const req = new Request(url, init);
		expect(req.url).toBe("https://api.cohere.com/v2/rerank");
		expect(req.headers.get("authorization")).toBe("Bearer COHERE_API_KEY");
		expect(await req.json()).toEqual({
			query: "q",
			documents: ["hello"],
			model: "rerank-v3.5",
		});
		return Response.json({ results: [{ index: 0 }] });
	});
	try {
		const response = await handle(
			new Request("http://localhost/v2/rerank", {
				method: "POST",
				headers: { "x-api-key": "HOBO_AI_TOKEN" },
				body: JSON.stringify({
					query: "q",
					documents: ["hello"],
					model: "cohere/rerank-v3.5",
				}),
			}),
		);
		expect(await response.json()).toEqual({ results: [{ index: 0 }] });
	} finally {
		handle.close();
	}
});

it("reserves only the token limit used by the selected endpoint", async () => {
	const send = vi.fn(async () => success());
	const handle = gateway(await settings(env, credentials), send);
	try {
		const chat = {
			model: id,
			messages: [{ role: "user", content: "Hi" }],
			max_output_tokens: 1,
		};
		expect(
			(await handle(call("/v1/chat/completions", "red", chat))).status,
		).toBe(400);
		expect(
			(
				await handle(
					call("/v1/chat/completions", "red", { ...chat, max_tokens: 8192 }),
				)
			).status,
		).toBe(402);
		expect(
			(
				await handle(
					call("/v1/responses", "red", {
						model: id,
						input: "Hi",
						max_tokens: 1,
					}),
				)
			).status,
		).toBe(400);
		expect(send).not.toHaveBeenCalled();
	} finally {
		handle.close();
	}
});

it("keeps the reservation when a stream ends with an error after preliminary usage", async () => {
	const db = ledger(":memory:");
	const [account] = (await settings(env, credentials)).accounts;
	if (!account) throw Error("Missing account");
	try {
		const response = await meter(db, account)(
			"/v1/messages",
			{ max_tokens: 10 },
			[id],
			async () =>
				new Response(
					'data: {"message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\ndata: {"error":{"type":"overloaded_error"}}\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		await response.text();
		expect(
			await db.read(account, new URL("http://localhost/v1/credits"))?.json(),
		).toMatchObject({
			total_used: "0.000000",
			reserved: expect.not.stringMatching(/^0\.000000$/u),
		});
	} finally {
		db.close();
	}
});

it("reserves and settles exactly 51 microdollars for 0.0051 cents", async () => {
	const db = ledger(":memory:");
	const [account] = (await settings(env, credentials)).accounts;
	if (!account) throw Error("Missing account");
	try {
		const response = await meter(db, { ...account, credits: 51 })(
			"/run",
			{ cents: 0.0051 },
			[id],
			async () => Response.json({ costCents: 0.0051, estimated: false }),
		);
		expect(response.status).toBe(200);
		const key = response.headers.get("x-generation-id");
		expect(
			await db
				.read(account, new URL("http://localhost/v1/generation?id=" + key))
				?.json(),
		).toMatchObject({
			data: { cost_basis: "reported", upstream_inference_cost: 0.000051 },
		});
		expect(
			await db.read(account, new URL("http://localhost/v1/credits"))?.json(),
		).toMatchObject({ total_used: "0.000051", reserved: "0.000000" });
	} finally {
		db.close();
	}
});

it("settles streamed Claude cache usage with the final output count", async () => {
	const db = ledger(":memory:");
	const [account] = (await settings(env, credentials)).accounts;
	if (!account) throw Error("Missing account");
	try {
		const response = await meter(db, account)(
			"/v1/messages",
			{ max_tokens: 32, stream: true },
			["anthropic/claude-sonnet-5-5"],
			async () =>
				new Response(
					'data: {"message":{"usage":{"input_tokens":100,"cache_read_input_tokens":1000,"output_tokens":1}}}\n\ndata: {"usage":{"output_tokens":20}}\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		await response.text();
		const key = response.headers.get("x-generation-id");
		expect(
			await db
				.read(account, new URL("http://localhost/v1/generation?id=" + key))
				?.json(),
		).toMatchObject({
			data: {
				cost_basis: "estimated",
				native_tokens_cached: 1000,
				native_tokens_prompt: 1100,
			},
		});
		expect(
			await db.read(account, new URL("http://localhost/v1/credits"))?.json(),
		).toMatchObject({ total_used: "0.000500", reserved: "0.000000" });
	} finally {
		db.close();
	}
});

it("refuses unpriced hosted tools on a funded account and reports unknown cost otherwise", async () => {
	const db = ledger(":memory:");
	const [account, unlimited] = (await settings(env, credentials)).accounts;
	if (!account || !unlimited) throw Error("Missing team");
	const send = vi.fn(async () => success());
	const body = { max_output_tokens: 128, tools: [{ type: "web_search" }] };
	try {
		expect(
			(await meter(db, account)("/v1/responses", body, [id], send)).status,
		).toBe(400);
		expect(send).not.toHaveBeenCalled();
		const reply = await meter(db, unlimited)("/v1/responses", body, [id], send);
		const key = reply.headers.get("x-generation-id");
		expect(
			await db
				.read(unlimited, new URL("http://localhost/v1/generation?id=" + key))
				?.json(),
		).toMatchObject({ data: { cost_known: false } });
	} finally {
		db.close();
	}
});

it.each(["truncated stream", "unknown write duration"])(
	"retains observed Claude usage and the reservation for %s",
	async (scenario) => {
		const db = ledger(":memory:");
		const [account] = (await settings(env, credentials)).accounts;
		if (!account) throw Error("Missing account");
		const stream = scenario === "truncated stream";
		const usage = {
			input_tokens: 100,
			output_tokens: 1,
			cache_read_input_tokens: 50,
			cache_creation_input_tokens: stream ? 0 : 20,
		};
		try {
			const response = await meter(db, account)(
				"/v1/messages",
				{ max_tokens: 32, stream },
				["anthropic/claude-sonnet-5-5"],
				async () =>
					stream
						? new Response(
								"data: " +
									JSON.stringify({
										type: "message_start",
										message: { usage },
									}) +
									"\n\n",
								{ headers: { "content-type": "text/event-stream" } },
							)
						: Response.json({ usage }),
			);
			await response.text();
			const key = response.headers.get("x-generation-id");
			expect(
				await db
					.read(account, new URL("http://localhost/v1/generation?id=" + key))
					?.json(),
			).toMatchObject({
				data: {
					cost_basis: "unknown",
					native_tokens_prompt: stream ? 150 : 170,
					native_tokens_completion: 1,
					native_tokens_cached: 50,
					native_tokens_cache_creation: stream ? 0 : 20,
				},
			});
			expect(
				await db.read(account, new URL("http://localhost/v1/credits"))?.json(),
			).toMatchObject({
				total_used: "0.000000",
				reserved: expect.not.stringMatching(/^0\.000000$/u),
			});
		} finally {
			db.close();
		}
	},
);
