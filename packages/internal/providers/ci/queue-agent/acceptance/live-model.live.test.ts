import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createCiAgent } from "@hobo/ci-agent-core/agent";
import { createMemoryJournal } from "@hobo/ci-agent-core/journal";
import { observeQueue } from "@hobo/ci-agent-core/planner";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createRepositories,
	type Repositories,
} from "../../../../ci/agent/test/fixtures/repository.js";
import { createAiSdkEngine } from "../src/ai-sdk-engine.js";
import { parseAgentConfig } from "../src/config.js";

const BASE = `export type Price = {
	amount: number;
};

export function total(prices: readonly Price[]): number {
	return prices.reduce((sum, price) => sum + price.amount, 0);
}
`;
const OURS = BASE.replace(
	"	amount: number;\n",
	"	amount: number;\n	currency: string;\n",
);
const THEIRS = BASE.replace(
	"	amount: number;\n",
	"	amount: number;\n	discount?: number;\n",
).replace("sum + price.amount", "sum + price.amount - (price.discount ?? 0)");

const local = process.env.HOBO_CI_AGENT_LIVE_BASE_URL;

describe.skipIf(!local)(
	"live model (OpenAI-compatible server)",
	// A small model on a CPU answers in minutes, not seconds.
	{ timeout: 900_000 },
	() => {
		let repos: Repositories;
		beforeEach(() => {
			repos = createRepositories();
			repos.seed({ "src/price.ts": BASE });
		});
		afterEach(() => repos.cleanup());

		it("resolves a real conflict into a merge that keeps both changes", async () => {
			const head = repos.commit("pr-1", { "src/price.ts": OURS });
			repos.pull(1, "pr-1");
			repos.commit("main", { "src/price.ts": THEIRS });
			const config = parseAgentConfig(
				JSON.stringify({
					mode: "suggest",
					engines: [
						{
							id: "live",
							kind: "gateway",
							model:
								process.env.HOBO_CI_AGENT_LIVE_MODEL ??
								"anthropic/claude-sonnet-5.5",
						},
					],
					// Room for a small model on a CPU.
					budget: { timeoutSeconds: 600 },
					// A small local model rates itself unevenly; under the default
					// 0.8 it abstains on some runs, which is the guardrail working.
					// The content assertions below still decide whether it merged
					// correctly.
					resolution: { minConfidence: 0.5 },
				}),
			);
			const comments: string[] = [];
			const agent = createCiAgent({
				config,
				queue: {
					baseRequiresChecks: async () => true,
					commitChecks: async () => ({ state: "none", failures: "" }),
					snapshot: async () =>
						observeQueue({
							repository: "hobo-labs/hobo",
							baseRef: "main",
							baseSha: repos.remoteRef("refs/heads/main"),
							observedAt: new Date().toISOString(),
							entries: [
								{
									number: 1,
									headSha: head,
									headRef: "pr-1",
									baseRef: "main",
									position: 0,
									enqueuedAt: new Date().toISOString(),
									changedPaths: ["src/price.ts"],
									started: false,
									fork: false,
								},
							],
						}),
				},
				publisher: {
					comment: async (_, body) => {
						comments.push(body);
					},
					enqueue: async () => {},
				},
				workspace: repos.workspace(),
				// The configuration allows only an https base URL; a local server is
				// plain http, so its engine is built from the model directly.
				engines: [
					createAiSdkEngine({
						id: "live",
						modelName: process.env.HOBO_CI_AGENT_LIVE_MODEL ?? "local",
						model: createOpenAICompatible({
							name: "local",
							baseURL: String(local),
							supportsStructuredOutputs: false,
						})(process.env.HOBO_CI_AGENT_LIVE_MODEL ?? "local"),
					}),
				],
				journal: createMemoryJournal(),
			});

			const report = await agent.tick();
			const [resolution] = report.resolutions;
			// The reason and any engine failure are in the comparison, so a failed
			// run says why.
			expect({
				number: resolution?.number,
				outcome: resolution?.outcome,
				reason: resolution?.reason,
				engineId: resolution?.engineId,
				engineFailures: report.engineFailures,
			}).toEqual({
				number: 1,
				outcome: "resolved",
				reason: "",
				engineId: "live",
				engineFailures: [],
			});
			expect(Number(resolution?.usage?.inputTokens)).toBeGreaterThan(0);
			const merged = repos.git(
				repos.agent,
				"show",
				`${resolution?.commitSha}:src/price.ts`,
			);
			// Both sides' lines, each exactly once, and nothing repeated.
			const count = (line: string) => merged.split(line).length - 1;
			expect({
				amount: count("\tamount: number;\n"),
				currency: count("\tcurrency: string;\n"),
				discount: count("\tdiscount?: number;\n"),
				total: count("price.amount - (price.discount ?? 0)"),
			}).toEqual({ amount: 1, currency: 1, discount: 1, total: 1 });
			expect(merged).not.toMatch(/^(<{7}|={7}|>{7})/m);
			expect(comments).toHaveLength(1);
			// The record of the run, for the pull request that lands this test.
			process.stdout.write(
				`${JSON.stringify({
					model: resolution?.model,
					inputTokens: Number(resolution?.usage?.inputTokens),
					outputTokens: Number(resolution?.usage?.outputTokens),
					confidence: resolution?.files[0]?.confidence,
				})}\n${merged}\n`,
			);
		});
	},
);
