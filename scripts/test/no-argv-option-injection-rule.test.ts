import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const root = join(import.meta.dirname, "../..");
const fixtures = join(import.meta.dirname, "fixtures/no-argv-option-injection");
const configDirectory = mkdtempSync(
	join(tmpdir(), "no-argv-option-injection-"),
);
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
			const flag = message.startsWith("`git rev-parse`")
				? "rev-parse --verify"
				: (/follows `([^`]+)`/u.exec(message)?.[1] ?? "operand");
			return `${position} ${flag}`;
		});
}

describe("anti-slop/no-argv-option-injection", () => {
	it("reports data-derived child-process arguments that an option parser can read as flags", () => {
		assert.deepEqual(findings("reject.ts"), [
			"13:45 --path-name",
			"14:33 operand",
			"15:29 -C",
			"16:32 -f",
			"17:23 operand",
			"19:22 operand",
			"22:42 --stat",
			"24:31 -f",
			"32:48 --commit",
			"38:45 operand",
			"38:53 operand",
			"43:33 rev-parse --verify",
			"51:42 --import",
		]);
	});

	it("accepts bound option values, operands after an end-of-options marker, values with a fixed prefix and argvOperand values", () => {
		assert.deepEqual(findings("accept.ts"), []);
	});
});
