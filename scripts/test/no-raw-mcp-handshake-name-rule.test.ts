import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const RULE = "anti-slop-hobo/no-raw-mcp-handshake-name";
const root = join(import.meta.dirname, "../..");
const scratch = mkdtempSync(join(tmpdir(), "no-raw-mcp-handshake-name-"));
const config = join(scratch, ".oxlintrc.json");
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
after(() => rmSync(scratch, { recursive: true, force: true }));

function findingLines(
	name: string,
	lines: readonly string[],
): readonly number[] {
	const file = join(scratch, name);
	writeFileSync(file, `${lines.join("\n")}\n`);
	const result = spawnSync(
		join(root, "node_modules/.bin/oxlint"),
		["-c", config, "--format=unix", "--threads=1", file],
		{ cwd: root, encoding: "utf8" },
	);
	assert.equal(result.error, undefined);
	return result.stdout
		.split("\n")
		.filter((line) =>
			line.includes("anti-slop-hobo(no-raw-mcp-handshake-name)"),
		)
		.map((line) => Number(/:(\d+):\d+:/u.exec(line)?.[1]))
		.sort((a, b) => a - b);
}

describe(RULE, () => {
	it("reports the name spelled as a string, a template, a member or a key", () => {
		assert.deepEqual(
			findingLines("rejected.ts", [
				`export const a = process.env.HOBO_MCP_HANDSHAKE;`,
				`export const b = process.env["HOBO_MCP_HANDSHAKE"];`,
				"export const c = (v: string) => `HOBO_MCP_HANDSHAKE=${v}`;",
				`export const d = { HOBO_MCP_HANDSHAKE: "opensesame" };`,
			]),
			[1, 2, 3, 4],
		);
	});

	it("accepts the name imported from @hobo/mcp/handshake", () => {
		assert.deepEqual(
			findingLines("accepted.ts", [
				`import { HOBO_MCP_HANDSHAKE } from "@hobo/mcp/handshake";`,
				"export const a = process.env[HOBO_MCP_HANDSHAKE];",
				"export const b = (v: string) => `${HOBO_MCP_HANDSHAKE}=${v}`;",
				"export const c = { [HOBO_MCP_HANDSHAKE]: 1 };",
				`export const d = "HOBO_CREDENTIALS_OTHER";`,
			]),
			[],
		);
	});
});
