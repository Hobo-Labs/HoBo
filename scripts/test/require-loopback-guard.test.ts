import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import oxlintConfig from "../../oxlint.config.ts";

const root = resolve(import.meta.dirname, "../..");
const RULE = "anti-slop-hobo/require-loopback-guard";
const FIXTURES = "scripts/test/fixtures/require-loopback-guard";

function findings(fixture: string): readonly string[] {
	const dir = mkdtempSync(join(tmpdir(), "require-loopback-guard-"));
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
			["-c", config, "-f", "unix", `${FIXTURES}/${fixture}`],
			{ cwd: root, encoding: "utf8" },
		);
		assert.equal(result.error, undefined);
		return result.stdout
			.split("\n")
			.filter((line) => line.startsWith(FIXTURES))
			.map((line) => line.split(": ")[0] ?? line);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("require-loopback-guard", () => {
	it("flags a loopback server and a request listener that skip the guard", () => {
		assert.deepEqual(findings("unguarded.ts"), [
			`${FIXTURES}/unguarded.ts:3:21`,
			`${FIXTURES}/unguarded.ts:9:1`,
		]);
	});

	it("accepts guarded loopback servers, non-loopback servers and TCP servers", () => {
		assert.deepEqual(findings("guarded.ts"), []);
	});

	it("is enabled for every package, app and repository script outside tests", () => {
		const overrides = oxlintConfig.overrides ?? [];
		const enabledAt = overrides.findIndex(
			(override) => override.rules?.[RULE] === "error",
		);
		const disabledAt = overrides.findIndex(
			(override) => override.rules?.[RULE] === "off",
		);
		assert.deepEqual(overrides[enabledAt]?.files, [
			"packages/**",
			"apps/**",
			"scripts/**",
		]);
		assert.ok(overrides[disabledAt]?.files.includes("**/test/**"));
		assert.ok(enabledAt >= 0 && enabledAt < disabledAt);
	});
});
