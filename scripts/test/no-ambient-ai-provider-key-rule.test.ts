import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import oxlintConfig from "../../oxlint.config.ts";

const RULE = "anti-slop-hobo/no-ambient-ai-provider-key";
const root = join(import.meta.dirname, "../..");
const scratch = mkdtempSync(join(tmpdir(), "no-ambient-ai-provider-key-"));
const config = join(scratch, ".oxlintrc.json");
writeFileSync(
	config,
	JSON.stringify({
		categories: { correctness: "off" },
		jsPlugins: [
			{
				name: "anti-slop-hobo",
				specifier: join(root, "tools/oxlint/anti-slop-hobo/index.ts"),
			},
		],
		rules: { [RULE]: "error" },
	}),
);
after(() => rmSync(scratch, { recursive: true, force: true }));

function findings(name: string, lines: readonly string[]): readonly string[] {
	const file = join(scratch, name);
	writeFileSync(file, `${lines.join("\n")}\n`);
	const result = spawnSync(
		join(root, "node_modules/.bin/oxlint"),
		["-c", config, "--format=unix", "--threads=1", file],
		{ cwd: root, encoding: "utf8" },
	);
	assert.equal(result.error, undefined);
	return result.stdout
		.split("\n")
		.filter((line) =>
			line.includes("anti-slop-hobo(no-ambient-ai-provider-key)"),
		)
		.map((line) => {
			const [, at = "", factory = ""] =
				/:(\d+):\d+: Calls (\w+) /u.exec(line) ?? [];
			return `${at} ${factory}`;
		})
		.sort();
}

describe(RULE, () => {
	it("reports provider factories called without an explicit key", () => {
		assert.deepEqual(
			findings("rejected.ts", [
				`import { createAnthropic } from "@ai-sdk/anthropic";`,
				`import { createOpenAI as openai } from "@ai-sdk/openai";`,
				`import { createGateway } from "ai";`,
				"export const anthropic = createAnthropic();",
				`export const renamed = openai({ baseURL: "https://example.test" });`,
				"export const gateway = createGateway({});",
				"export async function load() {",
				`	return (await import("@ai-sdk/mistral")).createMistral();`,
				"}",
			]),
			[
				"4 createAnthropic",
				"5 createOpenAI",
				"6 createGateway",
				"8 createMistral",
			],
		);
	});

	it("accepts explicit keys, arguments it cannot see into and non-provider helpers", () => {
		assert.deepEqual(
			findings("accepted.ts", [
				`import { createAnthropic } from "@ai-sdk/anthropic";`,
				`import { createGateway, createIdGenerator } from "ai";`,
				`import { createJsonResponseHandler } from "@ai-sdk/provider-utils";`,
				`import { createXai } from "@ai-sdk/xai";`,
				`import { createOpenAICompatible } from "@ai-sdk/openai-compatible";`,
				"export function engines(apiKey: string, options: { apiKey?: string }) {",
				"	return [",
				"		createAnthropic({ apiKey }),",
				`		createAnthropic({ authToken: () => apiKey }),`,
				"		createGateway(options),",
				`		createXai({ baseURL: "https://example.test", ...options }),`,
				`		createOpenAICompatible({ name: "local", baseURL: "http://127.0.0.1" }),`,
				"		createIdGenerator(),",
				"		createJsonResponseHandler,",
				"	];",
				"}",
				"export async function load(options: { apiKey?: string }) {",
				`	return (await import("@ai-sdk/openai")).createOpenAI(options);`,
				"}",
			]),
			[],
		);
	});

	it("enables the rule for the whole tree in the repository config", () => {
		const overrides = oxlintConfig.overrides ?? [];
		const scope = overrides.find(
			(override) => override.rules?.[RULE] === "error",
		);
		assert.deepEqual(scope?.files, ["**"]);
		assert.equal(
			overrides.filter(
				(override) => override.rules !== undefined && RULE in override.rules,
			).length,
			1,
		);
	});
});
