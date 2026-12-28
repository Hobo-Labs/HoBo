import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import config from "../../oxlint.config.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const fixtures = join(root, "scripts/test/fixtures/anti-slop-codegen");
const plugin = join(root, "tools/oxlint/anti-slop/codegen/index.ts");
const RULE = "anti-slop-codegen/no-unsafe-source-interpolation";

const scratch = mkdtempSync(join(tmpdir(), "hobo-slop-codegen-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const ruleOnly = join(scratch, "oxlint.json");
writeFileSync(
	ruleOnly,
	JSON.stringify({
		categories: { correctness: "off" },
		jsPlugins: [{ name: "anti-slop-codegen", specifier: plugin }],
		rules: { [RULE]: "error" },
	}),
);

function flaggedLines(fixture: string): number[] {
	const run = spawnSync(
		join(root, "node_modules/.bin/oxlint"),
		["-c", ruleOnly, "--format", "unix", join(fixtures, fixture)],
		{ cwd: root, encoding: "utf8" },
	);
	assert.notEqual(run.status, null, run.stderr);
	return run.stdout
		.split("\n")
		.filter((line) => line.includes("no-unsafe-source-interpolation"))
		.map((line) => Number(line.split(":")[1]));
}

describe("anti-slop-codegen no-unsafe-source-interpolation", () => {
	it("flags each raw interpolation that reaches a write or eval sink", () => {
		assert.deepEqual(flaggedLines("unsafe.ts"), [5, 9, 14]);
	});

	it("passes quoted, branded, layout-only and fixed-format holes", () => {
		assert.deepEqual(flaggedLines("safe.ts"), []);
	});

	it("is an error for production sources in the repository config", () => {
		const override = config.overrides?.find(
			(entry) => entry.rules?.[RULE] !== undefined,
		);
		assert.deepEqual(override?.files, [
			"packages/**/src/**",
			"apps/**/src/**",
			"apps/*/{config,core,platform,cli,pwa,mcp,acp}/**/*.ts",
		]);
		assert.deepEqual(override?.jsPlugins, [
			{
				name: "anti-slop-codegen",
				specifier: "./tools/oxlint/anti-slop/codegen/index.ts",
			},
		]);
		assert.equal(override?.rules?.[RULE], "error");
	});
});
