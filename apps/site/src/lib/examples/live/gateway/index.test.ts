import { providers } from "@hobo/ai/catalog";
import { expect, it, vi } from "vitest";
import { digest, relay, runWorkload } from "../worker.js";

it("applies the AI app's budget and destination policy at the site relay", async () => {
	const [anthropic] = providers;
	const worker = relay("gateway", "id", await digest("test-secret"));
	const api = vi.fn(async () =>
		Response.json({
			model: anthropic.initial,
			content: [{ type: "text", text: "Pear" }],
			usage: { input_tokens: 15, output_tokens: 3 },
		}),
	);
	vi.stubGlobal("fetch", api);
	try {
		const send = (changes: Record<string, number | string>) =>
			worker.fetch(
				new Request("https://relay.example/run", {
					method: "POST",
					headers: { Authorization: "Bearer test-secret" },
					body: JSON.stringify({
						prompt: "Name a fruit.",
						preference: "quality",
						cents: 0.2,
						keys: { anthropic: "example-key" },
						policy: { routes: [{ tag: anthropic.tag, id: anthropic.initial }] },
						...changes,
					}),
				}),
			);
		expect((await send({ cents: 0.001 })).status).toBe(400);
		expect((await send({ endpoints: "https://example.org" })).status).toBe(400);
		expect(api).not.toHaveBeenCalled();
		expect(await (await send({})).json()).toMatchObject({
			provider: "Anthropic",
			answer: "Pear",
		});
		expect(api).toHaveBeenCalledWith(
			anthropic.endpoint,
			expect.objectContaining({ method: "POST" }),
		);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("routes the same question by budget before contacting either provider", async () => {
	const [anthropic, openai] = providers;
	const sonnet = { tag: anthropic.tag, id: "claude-sonnet-5-5" };
	const mini = { tag: openai.tag, id: "gpt-4.1-mini" };
	const send = vi.fn(async (url: Parameters<typeof fetch>[0]) =>
		Response.json(
			url === anthropic.endpoint
				? {
						model: sonnet.id,
						content: [{ type: "text", text: "Tokyo" }],
						usage: { input_tokens: 20, output_tokens: 2 },
					}
				: {
						model: mini.id,
						choices: [{ message: { content: "Tokyo" } }],
						usage: { prompt_tokens: 20, completion_tokens: 2 },
					},
		),
	);
	const ask = (
		cents: number,
		preference = "quality",
		routes = [sonnet, mini],
	) =>
		runWorkload(
			"gateway",
			{
				prompt: "What is Japan’s capital?",
				preference,
				cents,
				policy: { routes },
				keys: { anthropic: "first-example", openai: "second-example" },
			},
			send,
		);

	await expect(ask(0.05, "quality", [sonnet])).rejects.toThrow(
		"No question was sent",
	);
	await expect(ask(0)).rejects.toThrow("No question was sent");
	expect(send).not.toHaveBeenCalled();
	await expect(ask(0.05)).resolves.toMatchObject({ model: mini.id });
	await expect(ask(0.2)).resolves.toMatchObject({ model: sonnet.id });
	await expect(ask(0.2, "economy")).resolves.toMatchObject({ model: mini.id });
	expect(send.mock.calls.map(([url]) => url)).toEqual([
		openai.endpoint,
		anthropic.endpoint,
		openai.endpoint,
	]);
});

it("auto compares task cost across models on one connected provider", async () => {
	const requests: Request[] = [];
	const send: typeof fetch = async (url, init) => {
		requests.push(new Request(url, init));
		return Response.json({
			model: "gpt-4.1-mini",
			choices: [{ message: { content: "done" } }],
			usage: { prompt_tokens: 20, completion_tokens: 12 },
		});
	};
	const input = {
		prompt: "Implement a TypeScript function that sorts dates.",
		preference: "auto",
		keys: { openai: "example" },
		cents: 0.2,
		policy: {
			routes: ["gpt-4.1-nano", "gpt-4.1-mini"].map((id) => ({
				tag: "openai",
				id,
			})),
		},
	};
	await expect(runWorkload("gateway", input, send)).resolves.toMatchObject({
		model: "gpt-4.1-mini",
		task: { tier: "standard", category: "code" },
	});
	await expect(
		runWorkload(
			"gateway",
			{ ...input, prompt: "Prove linearizability of this consensus protocol." },
			send,
		),
	).rejects.toThrow("No model meets");
	expect(requests).toHaveLength(1);
});
