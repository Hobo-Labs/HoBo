import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const root = join(import.meta.dirname, "../..");
const fixtures = join(root, "scripts/test/fixtures/archive-join");
const scratch = mkdtempSync(join(tmpdir(), "hobo-archive-join-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function lint(): Map<string, number[]> {
	const config = join(scratch, "oxlintrc.json");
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
			rules: { "anti-slop/no-unchecked-archive-join": "error" },
		}),
	);
	const result = spawnSync(
		join(root, "node_modules/.bin/oxlint"),
		["-c", config, "--threads=1", "-f", "unix", fixtures],
		{ cwd: root, encoding: "utf8" },
	);
	const lines = new Map<string, number[]>();
	for (const line of result.stdout.split("\n")) {
		const match =
			/([^/:]+\.ts):(\d+):\d+: .*\[Error\/anti-slop\(no-unchecked-archive-join\)\]/u.exec(
				line,
			);
		if (match === null) continue;
		const [, file = "", at = ""] = match;
		lines.set(file, [...(lines.get(file) ?? []), Number(at)]);
	}
	assert.notEqual(result.status, null, result.stderr);
	return lines;
}

function joinLines(file: string): number[] {
	return readFileSync(join(fixtures, file), "utf8")
		.split("\n")
		.flatMap((line, index) =>
			/\b(?:join|resolve)\(/u.test(line) ? [index + 1] : [],
		);
}

describe("anti-slop/no-unchecked-archive-join", () => {
	const reported = lint();

	it("flags every join of a tar, zip or OCI entry name or request value", () => {
		assert.deepEqual(reported.get("rejected.ts"), joinLines("rejected.ts"));
	});

	it("accepts values that went through resolveInside and directory listings", () => {
		assert.equal(reported.get("accepted.ts"), undefined);
	});
});
