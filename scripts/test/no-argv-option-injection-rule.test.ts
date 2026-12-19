import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const root = join(import.meta.dirname, "../..");
const fixtures = join(import.meta.dirname, "fixtures/no-argv-option-injection");
const configDirectory = mkdtempSync(join(tmpdir(), "no-argv-option-injection-"));
const config = join(configDirectory, ".oxlintrc.json");
writeFileSync(
	config,
	JSON.stringify({
		categories: { correctness: "off" },
		jsPlugins: [
			{
				name: "anti-slop",
				specifier: join(root, "tools/oxlint/anti-slop/index.ts"),
			},
		],
		rules: { "anti-slop/no-argv-option-injection": "error" },
	}),
);
after(() => rmSync(configDirectory, { recursive: true, force: true }));

function findings(fixture: string): readonly string[] {
	const result = spawnSync(
		join(root, "node_modules/.bin/oxlint"),
		["-c", config, "--format=unix", join(fixtures, fixture)],
		{ cwd: root, encoding: "utf8" },
	);
	assert.equal(result.error, undefined);
	return result.stdout
		.split("\n")
		.filter((line) => line.includes("anti-slop(no-argv-option-injection)"))
		.map((line) => {
			const [, position = "", message = ""] =
				/:(\d+:\d+): (.*?) \[/u.exec(line) ?? [];
			const flag = /follows `([^`]+)`/u.exec(message)?.[1] ?? "operand";
			return `${position} ${flag}`;
		});
}

describe("anti-slop/no-argv-option-injection", () => {
	it("reports data-derived child-process arguments that an option parser can read as flags", () => {
		assert.deepEqual(findings("reject.ts"), [
			"8:45 --path-name",
			"9:33 operand",
			"10:29 -C",
			"11:32 -f",
			"12:23 operand",
			"14:22 operand",
			"15:67 --stat",
			"16:31 -f",
		]);
	});

	it("accepts bound option values, operands after an end-of-options marker and values with a fixed prefix", () => {
		assert.deepEqual(findings("accept.ts"), []);
	});
});
