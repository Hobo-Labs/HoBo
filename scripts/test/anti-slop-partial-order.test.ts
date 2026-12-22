import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const root = join(import.meta.dirname, "../..");
const oxlint = join(root, "node_modules/.bin/oxlint");
const fixtures = join(root, "scripts/test/fixtures/partial-order");
const RULE = "anti-slop/no-partial-order-comparison";

const scratch = mkdtempSync(join(tmpdir(), "hobo-partial-order-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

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
		rules: { [RULE]: "error" },
	}),
);

interface Diagnostic {
	readonly code: string;
	readonly labels: readonly { readonly span: { readonly line: number } }[];
}

function flaggedLines(fixture: string): readonly number[] {
	const run = spawnSync(
		oxlint,
		["-c", config, "--format=json", join(fixtures, fixture)],
		{ cwd: root, encoding: "utf8" },
	);
	assert.notEqual(run.stdout, "", run.stderr);
	const report: { readonly diagnostics: readonly Diagnostic[] } = JSON.parse(
		run.stdout,
	);
	assert.ok(
		report.diagnostics.every(
			(diagnostic) =>
				diagnostic.code === "anti-slop(no-partial-order-comparison)",
		),
		JSON.stringify(report.diagnostics),
	);
	return report.diagnostics.map(
		(diagnostic) => diagnostic.labels[0]?.span.line ?? 0,
	);
}

describe(RULE, () => {
	it("rejects every partial order in the negative-control fixture", () => {
		assert.deepEqual(
			flaggedLines("rejected.ts"),
			[7, 11, 15, 19, 23, 27, 30, 37, 41, 46],
		);
	});

	it("accepts total orders, string sorts and numeric units", () => {
		assert.deepEqual(flaggedLines("accepted.ts"), []);
	});
});
