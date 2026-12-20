import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const plugin = join(root, "tools/oxlint/hobo");
const rejected = join(plugin, "fixtures/rejected.ts");
const accepted = join(plugin, "fixtures/accepted.ts");
const scratch = mkdtempSync(join(tmpdir(), "hobo-oxlint-rules-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const FINDING = /^(.+?):(\d+):\d+: .*\[Error\/hobo\(([a-z-]+)\)\]$/u;

function findings(): readonly string[] {
	const config = join(scratch, "oxlintrc.json");
	writeFileSync(
		config,
		JSON.stringify({
			categories: { correctness: "off" },
			jsPlugins: [{ name: "hobo", specifier: join(plugin, "index.ts") }],
			rules: {
				"hobo/no-input-default-coercion": "error",
				"hobo/no-unchecked-map-entries": "error",
			},
		}),
	);
	const run = spawnSync(
		join(root, "node_modules/.bin/oxlint"),
		["-c", config, "--format=unix", "--threads=1", rejected, accepted],
		{ cwd: root, encoding: "utf8" },
	);
	assert.ok(run.status === 0 || run.status === 1, run.stderr);
	return run.stdout
		.split("\n")
		.flatMap((line) => {
			const [, file, row, rule] = FINDING.exec(line) ?? [];
			return file === undefined
				? []
				: [`${relative(plugin, join(root, file))}:${row} ${rule}`];
		})
		.sort();
}

describe("hobo Oxlint rules", () => {
	it("reject every coercion and unchecked map in the negative control and nothing in the accepted fixture", () => {
		assert.deepEqual(findings(), [
			"fixtures/rejected.ts:10 no-input-default-coercion",
			"fixtures/rejected.ts:17 no-input-default-coercion",
			"fixtures/rejected.ts:2 no-input-default-coercion",
			"fixtures/rejected.ts:25 no-input-default-coercion",
			"fixtures/rejected.ts:31 no-unchecked-map-entries",
			"fixtures/rejected.ts:37 no-unchecked-map-entries",
			"fixtures/rejected.ts:6 no-input-default-coercion",
		]);
	});
});
