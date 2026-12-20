import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";

import oxlintConfig from "../../oxlint.config.ts";

const root = resolve(import.meta.dirname, "../..");
const fixtures = "scripts/test/fixtures/interactive-package-manager-spawn";
const RULE = "anti-slop-hobo/no-interactive-package-manager-spawn";
const FINDING =
	/^[^:]+:(\d+:\d+): `([^`]+)`.*? Add `([^`]+)`.*\[Error\/anti-slop-hobo\(no-interactive-package-manager-spawn\)\]$/u;

let scratch = "";
let config = "";

function findings(file: "accept.ts" | "reject.ts"): string[] {
	const result = spawnSync(
		join(root, "node_modules", ".bin", "oxlint"),
		["-c", config, "--format=unix", "--threads=1", `${fixtures}/${file}`],
		{ cwd: root, encoding: "utf8" },
	);
	assert.equal(result.error, undefined);
	assert.equal(result.status, file === "reject.ts" ? 1 : 0, result.stderr);
	return result.stdout.split("\n").flatMap((line) => {
		if (!line.startsWith(fixtures)) return [];
		const finding = FINDING.exec(line);
		assert.ok(finding, line);
		const [, at, command, flag] = finding;
		return [`${at} ${command} ${flag}`];
	});
}

describe(RULE, () => {
	before(() => {
		scratch = mkdtempSync(join(tmpdir(), "hobo-package-manager-spawn-"));
		config = join(scratch, "oxlint.json");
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
	});
	after(() => rmSync(scratch, { recursive: true, force: true }));

	it("rejects package-manager children that can prompt without a terminal, including the old SOURCE_WORKSPACE_INSTALL_ARGS", () => {
		assert.deepEqual(findings("reject.ts"), [
			"19:8 pnpm install --config.confirmModulesPurge=false",
			"20:2 pnpm install --config.confirmModulesPurge=false",
			"21:2 pnpm add --config.confirmModulesPurge=false",
			"22:2 pnpm i --config.confirmModulesPurge=false",
			"23:2 npx --yes",
			"24:2 npx --yes",
			"25:2 npm exec --yes",
			"26:2 npm init --yes",
			"27:2 pnpm rebuild --config.confirmModulesPurge=false",
			"28:2 npx --yes",
			"29:2 pnpm install --config.confirmModulesPurge=false",
			"30:2 npm exec --yes",
			"31:2 npx --yes",
			"32:2 npx --yes",
			"34:2 pnpm add --config.confirmModulesPurge=false",
		]);
	});

	it("accepts argv carrying the non-interactive flags, argv from a helper and commands that never prompt", () => {
		assert.deepEqual(findings("accept.ts"), []);
	});

	it("enables the rule for every linted file in the repository config", () => {
		assert.equal(oxlintConfig.rules?.[RULE], "error");
		assert.ok(
			oxlintConfig.jsPlugins?.some((plugin) =>
				isDeepStrictEqual(plugin, {
					name: "anti-slop-hobo",
					specifier: "./tools/oxlint/anti-slop-hobo/index.ts",
				}),
			),
		);
	});
});
