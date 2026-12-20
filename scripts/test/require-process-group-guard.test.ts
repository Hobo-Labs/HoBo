import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import oxlintConfig from "../../oxlint.config.ts";

const root = resolve(import.meta.dirname, "../..");
const RULE = "anti-slop-hobo/require-process-group-guard";
const FIXTURES = "scripts/test/fixtures/require-process-group-guard";

function findings(fixture: string): readonly string[] {
	const dir = mkdtempSync(join(tmpdir(), "require-process-group-guard-"));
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

describe("require-process-group-guard", () => {
	it("flags group kills by a parsed, defaulted, iterated or unchecked pid and kill(0)", () => {
		assert.deepEqual(findings("unguarded.ts"), [
			`${FIXTURES}/unguarded.ts:5:2`,
			`${FIXTURES}/unguarded.ts:9:2`,
			`${FIXTURES}/unguarded.ts:13:2`,
			`${FIXTURES}/unguarded.ts:17:2`,
			`${FIXTURES}/unguarded.ts:24:2`,
			`${FIXTURES}/unguarded.ts:28:28`,
			`${FIXTURES}/unguarded.ts:34:2`,
			`${FIXTURES}/unguarded.ts:40:2`,
		]);
	});

	it("accepts a spawned child's pid, a GroupLeaderPid (optionally nullable), a pid checked against 2 and child.kill", () => {
		assert.deepEqual(findings("guarded.ts"), []);
	});

	it("is enabled for every linted file, tests included", () => {
		const overrides = oxlintConfig.overrides ?? [];
		const enabledAt = overrides.reduce(
			(last, override, index) =>
				override.rules?.[RULE] === "error" ? index : last,
			-1,
		);
		assert.deepEqual(overrides[enabledAt]?.files, ["**"]);
		assert.ok(
			overrides
				.slice(enabledAt + 1)
				.every((override) => override.rules?.[RULE] === undefined),
		);
	});
});
