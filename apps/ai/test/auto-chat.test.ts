import type { JsonObject } from "@hobo/core/json";
import { expect, it, vi } from "vitest";
import { autoChat } from "../platform/auto.js";

const connections = [
	{ tag: "openai", model: "gpt-4.1-nano" },
	{ tag: "anthropic", model: "claude-sonnet-5-5" },
] as const;
const fact = "What is the capital of Japan?";
const proof = "Prove linearizability of this consensus protocol.";
function chat(prompts: string[], extra: JsonObject = {}) {
	return {
		model: "hobo/auto",
		messages: prompts.map((content) => ({ role: "user", content })),
		providerOptions: { gateway: { budgetCents: 5 } },
		...extra,
	};
}
const route = (body: JsonObject) =>
	autoChat(body, [...connections], vi.fn(), []);

it("retains the substantive task through repeated approvals and resets on a new question", async () => {
	const prompts = [proof, "yes", "continue!"];
	const { plan } = await route(chat(prompts));
	expect(plan.task).toMatchObject({ tier: "frontier", category: "code" });
	expect(plan.chosen?.id).toBe("claude-sonnet-5-5");
	await expect(
		route(
			chat(prompts, {
				providerOptions: { gateway: { budgetCents: 0.2 } },
			}),
		),
	).rejects.toThrow("No qualified model");
	expect((await route(chat([...prompts, fact]))).plan.chosen?.id).toBe(
		"gpt-4.1-nano",
	);
});

it("does not inflate complexity or predicted usage with approval text or gateway tags", async () => {
	const prompts = [fact, "yes", "proceed"];
	const plain = await route(chat(prompts));
	const tagged = await route(
		chat(prompts, {
			providerOptions: { gateway: { budgetCents: 5, tags: ["a".repeat(64)] } },
		}),
	);
	expect(plain.plan.task?.tier).toBe("light");
	expect(tagged.plan.chosen?.estimate).toEqual(plain.plan.chosen?.estimate);
	expect(tagged.plan.inputTokens).toBeGreaterThan(plain.plan.inputTokens);
});

it.each([null, 0, -1, 96.5, 8193])(
	"rejects output limit %s before reading a catalog",
	async (max) => {
		const fetcher = vi.fn();
		for (const key of ["max_tokens", "max_completion_tokens"]) {
			await expect(
				autoChat(
					chat([fact], { [key]: max }),
					[{ tag: "vercel", model: "openai/gpt-4.1-nano" }],
					fetcher,
					[],
				),
			).rejects.toThrow("Invalid output limit");
		}
		expect(fetcher).not.toHaveBeenCalled();
	},
);
it("preserves the largest supported completion limit", async () => {
	const result = await route(chat([fact], { max_completion_tokens: 8192 }));
	expect(result.plan.chosen?.outputTokens).toBe(8192);
	expect(result.payload.max_completion_tokens).toBe(8192);
});

it("accounts for assistant history without treating tool calls as text", async () => {
	const input = chat([fact]);
	const assistant = {
		role: "assistant",
		content: "Detailed context. ".repeat(20),
	};
	const history = {
		...input,
		messages: [
			...input.messages,
			assistant,
			{ role: "user", content: "continue" },
		],
	};
	const before = (await route(input)).plan.chosen?.estimate;
	const after = (await route(history)).plan.chosen?.estimate;
	expect(after?.estimatedInput).toBeGreaterThan(
		before?.estimatedInput ?? Infinity,
	);
	await expect(
		route({
			...input,
			messages: [...input.messages, { ...assistant, tool_calls: [{}] }],
		}),
	).rejects.toThrow("text messages");
});
