import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const root = join(import.meta.dirname, "../..");
const fixtures = join(import.meta.dirname, "fixtures/no-secret-argv");
const configDirectory = mkdtempSync(join(tmpdir(), "no-secret-argv-"));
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
		rules: { "anti-slop/no-secret-argv": "error" },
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
		.filter((line) => line.includes("anti-slop(no-secret-argv)"))
		.map((line) => {
			const [, position = "", message = ""] =
				/:(\d+:\d+): (.*?) \[/u.exec(line) ?? [];
			const name = /`([^`]+)`/u.exec(message)?.[1] ?? "owner store";
			return `${position} ${name}`;
		});
}

describe("anti-slop/no-secret-argv", () => {
	it("reports secret options, secret arguments and owner-store values on a child's command line", () => {
		assert.deepEqual(findings("reject.ts"), [
			"8:23 api-key",
			"8:41 token-file",
			"12:3 password",
			"13:3 webhook-secret-file",
			"22:3 --token",
			"25:19 --client-secret",
			"30:2 owner store",
			"31:2 owner store",
		]);
	});

	it("accepts the secret kind, secret files read from standard input and values passed outside argv", () => {
		assert.deepEqual(findings("accept.ts"), []);
	});
});
