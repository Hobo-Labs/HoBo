import type { EngineRequest } from "@hobo/ci-agent-core/resolver";
import { describe, expect, it } from "vitest";
import {
	createAiSdkHarnessRunner,
	createHarnessEngine,
	parseHarnessAnswer,
	withDestroyed,
} from "../src/harness-engine.js";

const request: EngineRequest = {
	path: "src/a.ts",
	oursLabel: "pull request #1",
	theirsLabel: "main",
	regions: [
		{ id: 0, ours: "a\n", base: "", theirs: "b\n", before: "", after: "" },
	],
	maxOutputTokens: 100,
	signal: new AbortController().signal,
};
const answer = { regions: [{ id: 0, resolution: "a\nb\n", confidence: 0.9 }] };

describe("harness engine", () => {
	it("reads the JSON answer, bare or in one fenced block", () => {
		expect(parseHarnessAnswer(JSON.stringify(answer))).toEqual(answer);
		expect(
			parseHarnessAnswer(
				`Here it is:\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`\n`,
			),
		).toEqual(answer);
		expect(() => parseHarnessAnswer("I merged it for you.")).toThrow();
		expect(() =>
			parseHarnessAnswer(
				JSON.stringify({ regions: [{ id: 0, resolution: 1 }] }),
			),
		).toThrow();
	});

	it.each(["claude-code", "codex"])(
		"validates the same conflict and usage with %s",
		async (adapter) => {
			const prompts: string[] = [];
			const engine = createHarnessEngine({
				id: "cc",
				adapter,
				runner: {
					run: async ({ prompt }) => {
						prompts.push(prompt);
						return {
							text: JSON.stringify(answer),
							usage: { inputTokens: 50, outputTokens: 10 },
						};
					},
				},
			});
			expect(await engine.resolve(request)).toEqual({
				regions: answer.regions,
				usage: { inputTokens: 50, outputTokens: 10 },
			});
			expect(JSON.parse(prompts[0] ?? "")).toMatchObject({
				path: "src/a.ts",
				regions: [{ id: 0 }],
			});
		},
	);

	it.each(["claude-code", "codex"])(
		"redacts %s errors and denies unknown usage",
		async (adapter) => {
			const engine = createHarnessEngine({
				id: "cc",
				adapter,
				runner: {
					run: async () => {
						throw new Error("private provider output");
					},
				},
			});
			await expect(engine.resolve(request)).rejects.toMatchObject({
				code: "failed",
				message: "Harness failed",
			});
			const unknown = createHarnessEngine({
				id: "cc",
				adapter,
				runner: {
					run: async () => ({
						text: JSON.stringify(answer),
						usage: { inputTokens: Number.NaN, outputTokens: 10 },
					}),
				},
			});
			await expect(unknown.resolve(request)).rejects.toMatchObject({
				code: "invalid-output",
			});
		},
	);

	it("builds the AI SDK harness agent for an installed runtime without starting it", async () => {
		const runner = await createAiSdkHarnessRunner("claude-code");
		expect(runner.run).toBeInstanceOf(Function);
		await expect(createAiSdkHarnessRunner("emacs")).rejects.toThrow(
			"unknown CI agent harness: emacs",
		);
		await expect(createAiSdkHarnessRunner("grok-build")).rejects.toThrow(
			"needs @ai-sdk/harness-grok-build installed",
		);
	});

	it.each([
		{ text: " ".repeat(1_048_577), outputTokens: 1 },
		{ text: JSON.stringify(answer), outputTokens: -1 },
		{ text: JSON.stringify(answer), outputTokens: request.maxOutputTokens + 1 },
	])(
		"rejects unsafe output or usage ($outputTokens tokens)",
		async ({ text, outputTokens }) => {
			const engine = createHarnessEngine({
				id: "cc",
				adapter: "codex",
				runner: {
					run: async () => ({ text, usage: { inputTokens: 1, outputTokens } }),
				},
			});
			await expect(engine.resolve(request)).rejects.toThrow();
		},
	);
	it.each([
		["the session never starts", ["sandbox"], "start"],
		["the run fails", ["session", "sandbox"], "run"],
		["the session cleanup fails", ["session", "sandbox"], "cleanup"],
	])("destroys the sandbox when %s", async (_, destroyed, failing) => {
		const calls: string[] = [];
		const resource = (name: string, fails: boolean) => ({
			async destroy() {
				calls.push(name);
				if (fails) throw new Error("stuck");
			},
		});
		const run = withDestroyed(resource("sandbox", false), async () => {
			if (failing === "start") throw new Error("start");
			return withDestroyed(
				resource("session", failing === "cleanup"),
				async () => {
					if (failing === "run") throw new Error("run");
					return "answer";
				},
			);
		});
		await expect(run).rejects.toThrow(failing);
		expect(calls).toEqual(destroyed);
	});

	it("does not run cancelled work or accept a late answer", async () => {
		const controller = new AbortController();
		let calls = 0;
		const engine = createHarnessEngine({
			id: "cc",
			adapter: "codex",
			runner: {
				run: async () => {
					calls++;
					controller.abort();
					return {
						text: JSON.stringify(answer),
						usage: { inputTokens: 1, outputTokens: 1 },
					};
				},
			},
		});
		for (let i = 0; i < 2; i++)
			await expect(
				engine.resolve({ ...request, signal: controller.signal }),
			).rejects.toMatchObject({ name: "AbortError" });
		expect(calls).toBe(1);
	});
});
