import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import oxlintConfig from "../../oxlint.config.ts";

const root = resolve(import.meta.dirname, "../..");
const RULE = "anti-slop-hobo/no-real-time-race-in-test";
const FIXTURES = "scripts/test/fixtures/real-time-race-in-test";

function findings(fixture: "accept.ts" | "reject.ts"): readonly string[] {
	const dir = mkdtempSync(join(tmpdir(), "real-time-race-in-test-"));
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
		assert.equal(result.status, fixture === "reject.ts" ? 1 : 0, result.stderr);
		return result.stdout
			.split("\n")
			.filter((line) => line.startsWith(FIXTURES))
			.map((line) => {
				assert.ok(
					line.endsWith("[Error/anti-slop-hobo(no-real-time-race-in-test)]"),
					line,
				);
				return line.split(": ")[0] ?? line;
			});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("no-real-time-race-in-test", () => {
	it("flags a short real sleep before an assertion and work completed after a short real deadline", () => {
		assert.deepEqual(
			findings("reject.ts").map((line) => line.split(":")[1]),
			["13", "19", "25", "31", "37", "47", "55"],
		);
	});

	it("accepts polling, slow doubles, deadlines over work that never completes and fake clocks", () => {
		assert.deepEqual(findings("accept.ts"), []);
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
