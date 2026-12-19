import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const root = join(import.meta.dirname, "../..");
const fixtures = join(import.meta.dirname, "fixtures/fail-open-decision");
const RULE = "anti-slop-hobo(no-fail-open-decision)";

interface OxlintDiagnostic {
	readonly code: string;
	readonly filename: string;
	readonly labels: readonly { readonly span: { readonly line: number } }[];
}

const configDirectory = mkdtempSync(join(tmpdir(), "fail-open-decision-"));
after(() => rmSync(configDirectory, { recursive: true, force: true }));

function lintFixtures(): readonly string[] {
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
			rules: { "anti-slop-hobo/no-fail-open-decision": "error" },
		}),
	);
	const result = spawnSync(
		join(root, "node_modules/.bin/oxlint"),
		["-c", config, "--threads=1", "-f", "json", "."],
		{ cwd: fixtures, encoding: "utf8" },
	);
	assert.equal(result.error, undefined);
	const report: { readonly diagnostics: readonly OxlintDiagnostic[] } =
		JSON.parse(result.stdout);
	return report.diagnostics
		.filter((diagnostic) => diagnostic.code === RULE)
		.map(
			(diagnostic) =>
				`${diagnostic.filename}:${diagnostic.labels[0]?.span.line}`,
		)
		.sort();
}

describe("anti-slop-hobo/no-fail-open-decision", () => {
	const findings = lintFixtures();

	it("rejects .some( and an early return true in Decision functions", () => {
		assert.deepEqual(findings, [
			"rejected.ts:14",
			"rejected.ts:23",
			"rejected.ts:5",
		]);
	});

	it("accepts a conjunction and leaves non-decision functions alone", () => {
		assert.deepEqual(
			findings.filter((finding) => finding.startsWith("accepted.ts")),
			[],
		);
	});
});
