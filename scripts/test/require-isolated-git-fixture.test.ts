import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import oxlintConfig from "../../oxlint.config.ts";

const root = resolve(import.meta.dirname, "../..");
const RULE = "anti-slop-hobo/require-isolated-git-fixture";
const FIXTURES = "scripts/test/fixtures/require-isolated-git-fixture";

function lintFixtures(): readonly string[] {
	const dir = mkdtempSync(join(tmpdir(), "require-isolated-git-fixture-"));
	try {
		const config = join(dir, "oxlint.json");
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
		const result = spawnSync(
			join(root, "node_modules/.bin/oxlint"),
			["-c", config, "-f", "unix", FIXTURES],
			{ cwd: root, encoding: "utf8" },
		);
		assert.equal(result.error, undefined);
		return result.stdout
			.split("\n")
			.filter((line) => line.startsWith(FIXTURES))
			.map((line) => (line.split(": ")[0] ?? line).slice(FIXTURES.length + 1))
			.sort();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("require-isolated-git-fixture", () => {
	it("reports the first git start of a file that does not import the module first, and nothing else", () => {
		assert.deepEqual(lintFixtures(), [
			"aliased.ts:3:1",
			"direct.ts:3:1",
			"imported-wrapper.ts:3:1",
			"late-import.ts:4:1",
			"local-wrapper.ts:7:1",
			"namespace.ts:4:1",
			"promisified.ts:5:7",
			"shell-argv.ts:3:1",
			"shell.ts:4:1",
			"type-import.ts:4:1",
		]);
	});

	it("is an error for test, feature, acceptance and fixture files, and off only for a corpus that never runs", () => {
		const configured = (oxlintConfig.overrides ?? []).filter(
			(override) => override.rules?.[RULE] !== undefined,
		);
		assert.deepEqual(
			configured.map((override) => [override.files, override.rules?.[RULE]]),
			[
				[
					[
						"**/test/**",
						"**/tests/**",
						"**/e2e/**",
						"**/features/**",
						"**/acceptance/**",
						"**/contracts/**",
						"**/fixtures/**",
						"**/*.test.*",
						"**/*.spec.*",
					],
					"error",
				],
				[["scripts/test/fixtures/no-argv-option-injection/**"], "off"],
			],
		);
	});
});
