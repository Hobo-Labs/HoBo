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
	"anti-slop-hobo/no-lifo-global-restore",
	"anti-slop-hobo/no-recency-correlated-result",
	"anti-slop-hobo/no-unbounded-module-cache",
	"anti-slop-hobo/no-unguarded-freshness",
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

	it("rejects every shape of writing a saved value back into process-global state", () => {
		assert.deepEqual(
			findings("lifo-restore-rejected.ts"),
			["15", "25", "33", "41", "48", "5", "55", "56", "62"].map(
				(line) => `${line} no-lifo-global-restore`,
			),
		);
	});

	it("accepts scoped overlays, chained delegation, defaults and shadowed names", () => {
		assert.deepEqual(findings("lifo-restore-accepted.ts"), []);
	});

	it("enables every rule for production sources in the repository config", () => {
		const production = oxlintConfig.overrides?.find(
			(override) =>
				override.files.includes("packages/**/src/**") &&
				RULES.some((rule) => rule in (override.rules ?? {})),
		);
		assert.ok(production, "no override covers packages/**/src/**");
		const enabled = new Map(Object.entries(production.rules ?? {}));
		for (const rule of RULES.filter(
			(name) => name !== "anti-slop-hobo/no-lifo-global-restore",
		))
			assert.equal(enabled.get(rule), "error");
	});

	it("enables the LIFO-restore rule for runtime and test-support code, not test files", () => {
		const rule = "anti-slop-hobo/no-lifo-global-restore";
		const overrides = oxlintConfig.overrides ?? [];
		const enabling = overrides.findIndex(
			(override) =>
				override.rules?.[rule] === "error" &&
				["packages/**", "apps/**", "tools/**", "scripts/**", "test/**"].every(
					(glob) => override.files.includes(glob),
				),
		);
		assert.notEqual(enabling, -1, `no override enables ${rule}`);
		const disabling = overrides.findIndex(
			(override) =>
				override.rules?.[rule] === "off" &&
				override.files.includes("**/*.test.ts"),
		);
		assert.ok(
			disabling > enabling,
			`test files must turn ${rule} off afterwards`,
		);
	});
});
