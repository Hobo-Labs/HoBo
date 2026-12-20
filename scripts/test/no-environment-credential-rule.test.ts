import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import oxlintConfig from "../../oxlint.config.ts";

const RULE = "anti-slop-hobo/no-environment-credential";
const EXCEPTIONS = [
	"examples/ci-runner-balancing/src/bin/host-runner.ts",
	"examples/ci-runner-balancing/src/bin/rebalance.ts",
	"packages/internal/providers/secrets/opensesame/test/fixtures/fake-opensesame.mts",
	"packages/internal/providers/secrets/opensesame/test/real/child-fetch.mts",
];
const root = join(import.meta.dirname, "../..");
const scratch = mkdtempSync(join(tmpdir(), "no-environment-credential-"));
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

const env = ["process", "env"].join(".");
const metaEnv = ["import", "meta", "env"].join(".");
const locator = (name: string) => `${["env", ""].join(":")}//${name}`;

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
			line.includes("anti-slop-hobo(no-environment-credential)"),
		)
		.map((line) => {
			const [, at = "", message = ""] =
				/:(\d+):\d+: (.*?) \[/u.exec(line) ?? [];
			return `${at} ${/^(Reads|Names)/u.exec(message)?.[1] ?? message}`;
		})
		.sort();
}

describe(RULE, () => {
	it("reports credential-shaped environment reads and env:// credential locators", () => {
		assert.deepEqual(
			findings("rejected.ts", [
				`export const token = ${env}.SAMPLE_API_TOKEN;`,
				`export const password = ${env}["SAMPLE_PASSWORD"];`,
				`export const secret = ${metaEnv}.SAMPLE_CLIENT_SECRET;`,
				`export const { SAMPLE_DEPLOY_KEY } = ${env};`,
				`export const ref = { credentialRef: "${locator("SAMPLE_API_TOKEN")}" };`,
				`export const constant = "${locator("SAMPLE_CREDENTIAL")}";`,
				`export const template = \`${locator("SAMPLE_ACCESS_TOKEN")}\`;`,
				`export const optional = ${env}.SAMPLE_API_TOKEN ?? "";`,
				`export const keyFile = ${env}.SAMPLE_PRIVATE_KEY_FILE;`,
				`export const tokenFile = ${env}["SAMPLE_TOKEN_FILE"];`,
				`export const { SAMPLE_CREDENTIALS_FILE } = ${env};`,
			]),
			[
				"1 Reads",
				"2 Reads",
				"3 Reads",
				"4 Reads",
				"5 Names",
				"6 Names",
				"7 Names",
				"8 Reads",
				"9 Reads",
				"10 Reads",
				"11 Reads",
			].sort(),
		);
	});

	it("accepts other names, the per-job token, owner entries, writes and values the file stubs", () => {
		assert.deepEqual(
			findings("accepted.ts", [
				`import { vi } from "vitest";`,
				`export const region = ${env}.SAMPLE_REGION;`,
				`export const configFile = ${env}.SAMPLE_CONFIG_FILE;`,
				`export const perJob = ${env}.GITHUB_TOKEN;`,
				`export const owner = { credentialRef: "owner://SAMPLE_API_TOKEN" };`,
				`export const plain = "${locator("SAMPLE_REGION")}";`,
				"export function plant(): string | undefined {",
				`	vi.stubEnv("SAMPLE_PLANTED_TOKEN", "fixture");`,
				`	${env}.SAMPLE_WRITTEN_TOKEN = "fixture";`,
				`	delete ${env}.SAMPLE_WRITTEN_TOKEN;`,
				`	return ${env}.SAMPLE_PLANTED_TOKEN;`,
				"}",
			]),
			[],
		);
	});

	it("enables the rule for the whole tree and turns it off only for the listed files", () => {
		const overrides = oxlintConfig.overrides ?? [];
		const scope = overrides.find(
			(override) => override.rules?.[RULE] === "error",
		);
		assert.deepEqual(scope?.files, ["**"]);
		const exceptions = overrides.filter(
			(override) => override.rules?.[RULE] === "off",
		);
		assert.deepEqual(
			exceptions.flatMap((override) => override.files),
			EXCEPTIONS,
		);
		for (const file of EXCEPTIONS)
			assert.ok(existsSync(join(root, file)), `${file} does not exist`);
	});
});
