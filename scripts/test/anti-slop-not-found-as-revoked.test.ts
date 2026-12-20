import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const root = join(import.meta.dirname, "../..");
const fixtures = join(import.meta.dirname, "fixtures/not-found-as-revoked");
const RULE = "anti-slop-hobo(no-not-found-as-revoked)";

interface OxlintDiagnostic {
	readonly code: string;
	readonly filename: string;
	readonly labels: readonly { readonly span: { readonly line: number } }[];
}

const configDirectory = mkdtempSync(join(tmpdir(), "not-found-as-revoked-"));
after(() => rmSync(configDirectory, { recursive: true, force: true }));

function lintFixture(file: "accepted.ts" | "rejected.ts"): readonly string[] {
	const config = join(configDirectory, "oxlint.json");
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
			rules: { "anti-slop-hobo/no-not-found-as-revoked": "error" },
		}),
	);
	const result = spawnSync(
		join(root, "node_modules/.bin/oxlint"),
		["-c", config, "--threads=1", "-f", "json", file],
		{ cwd: fixtures, encoding: "utf8" },
	);
	assert.equal(result.error, undefined);
	assert.equal(result.status, file === "rejected.ts" ? 1 : 0, result.stderr);
	const report: { readonly diagnostics: readonly OxlintDiagnostic[] } =
		JSON.parse(result.stdout);
	return report.diagnostics
		.map((diagnostic) => {
			assert.equal(diagnostic.code, RULE);
			assert.equal(diagnostic.filename, file);
			return `${diagnostic.filename}:${diagnostic.labels[0]?.span.line}`;
		})
		.sort();
}

describe("anti-slop-hobo/no-not-found-as-revoked", () => {
	it("rejects not-found success, a success set with 404 and swallowed revokes", () => {
		assert.deepEqual(lintFixture("rejected.ts"), [
			"rejected.ts:12",
			"rejected.ts:17",
			"rejected.ts:21",
			"rejected.ts:26",
			"rejected.ts:32",
			"rejected.ts:38",
			"rejected.ts:5",
		]);
	});

	it("accepts fail-closed revokes, lookups and stream cancels", () => {
		assert.deepEqual(lintFixture("accepted.ts"), []);
	});
});
