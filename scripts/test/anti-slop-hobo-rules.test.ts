import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";

import oxlintConfig from "../../oxlint.config.ts";

const root = resolve(import.meta.dirname, "../..");
const fixtures = "scripts/test/fixtures/anti-slop-hobo";
const RULES = [
	"anti-slop-hobo/no-recency-correlated-result",
	"anti-slop-hobo/no-unbounded-module-cache",
	"anti-slop-hobo/no-unguarded-freshness",
	"anti-slop-hobo/no-unstripped-header-forward",
];
const FINDING = /^[^:]+:(\d+):\d+: .*\[Error\/anti-slop-hobo\(([a-z-]+)\)\]$/u;

let scratch = "";
let config = "";

function findings(file: string): string[] {
	const result = spawnSync(
		join(root, "node_modules", ".bin", "oxlint"),
		["-c", config, "--format=unix", "--threads=1", `${fixtures}/${file}`],
		{ cwd: root, encoding: "utf8" },
	);
	assert.notEqual(result.status, null, result.stderr);
	return result.stdout
		.split("\n")
		.flatMap((line) => {
			const [, at, rule] = FINDING.exec(line) ?? [];
			return at === undefined ? [] : [`${at} ${rule}`];
		})
		.sort();
}

describe("anti-slop-hobo rules", () => {
	before(() => {
		scratch = mkdtempSync(join(tmpdir(), "hobo-anti-slop-hobo-"));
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
				rules: Object.fromEntries(RULES.map((rule) => [rule, "error"])),
			}),
		);
	});
	after(() => rmSync(scratch, { recursive: true, force: true }));

	it("rejects unbounded module caches, Date.now() stamp windows and newest-item lookups after a dispatch", () => {
		assert.deepEqual(findings("rejected.ts"), [
			"1 no-unbounded-module-cache",
			"19 no-unguarded-freshness",
			"2 no-unbounded-module-cache",
			"23 no-unguarded-freshness",
			"37 no-recency-correlated-result",
			"39 no-recency-correlated-result",
			"52 no-recency-correlated-result",
			"53 no-recency-correlated-result",
			"53 no-recency-correlated-result",
		]);
	});

	it("accepts bounded caches, registries, deadlines, isFresh itself and lookups bound to the dispatched id", () => {
		assert.deepEqual(findings("accepted.ts"), []);
	});

	it("rejects caller headers forwarded without the reserved-header boundary", () => {
		assert.deepEqual(findings("header-forward-rejected.ts"), [
			"15 no-unstripped-header-forward",
			"21 no-unstripped-header-forward",
			"25 no-unstripped-header-forward",
			"30 no-unstripped-header-forward",
		]);
	});

	it("accepts stripped, minted and non-request header forwarding", () => {
		assert.deepEqual(findings("header-forward-accepted.ts"), []);
	});

	it("enables every rule for production sources in the repository config", () => {
		const production = oxlintConfig.overrides?.find(
			(override) =>
				override.files.includes("packages/**/src/**") &&
				RULES.some((rule) => rule in (override.rules ?? {})),
		);
		assert.ok(production, "no override covers packages/**/src/**");
		const enabled = new Map(Object.entries(production.rules ?? {}));
		for (const rule of RULES) assert.equal(enabled.get(rule), "error");
	});
});
