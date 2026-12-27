import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";

import oxlintConfig from "../../oxlint.config.ts";

const root = resolve(import.meta.dirname, "../..");
const fixtures = "scripts/test/fixtures/anti-slop-hobo";
const RULES = [
	"anti-slop-hobo/no-direct-deployment-record-read",
	"anti-slop-hobo/no-lifo-global-restore",
	"anti-slop-hobo/no-recency-correlated-result",
	"anti-slop-hobo/no-unbounded-module-cache",
	"anti-slop-hobo/no-unguarded-freshness",
	"anti-slop-hobo/no-unstripped-header-forward",
];
const PROVIDER_TEST_RULE = "anti-slop-hobo/no-provider-double-without-pact";
const PROVIDER_FAKE_RULE = "anti-slop-hobo/no-handmade-provider-fake";
const COMPILE_RULE = "anti-slop-hobo/no-compile-into-dist-in-test";
const PROVIDER_FAKE = "provider-fake/test";
const FINDING = /^[^:]+:(\d+):\d+: .*\[Error\/anti-slop-hobo\(([a-z-]+)\)\]$/u;

let scratch = "";

function fixtureConfig(): void {
	writeFileSync(
		join(scratch, "oxlint.json"),
		JSON.stringify({
			categories: { correctness: "off" },
			jsPlugins: [
				{
					name: "anti-slop-hobo",
					specifier: join(root, "tools/oxlint/anti-slop-hobo/index.ts"),
				},
			],
			rules: Object.fromEntries(
				[...RULES, PROVIDER_TEST_RULE, PROVIDER_FAKE_RULE, COMPILE_RULE].map(
					(rule) => [rule, "error"],
				),
			),
		}),
	);
}

function findings(file: string): string[] {
	const result = spawnSync(
		join(root, "node_modules", ".bin", "oxlint"),
		[
			"-c",
			join(scratch, "oxlint.json"),
			"--format=unix",
			"--threads=1",
			`${fixtures}/${file}`,
		],
		{ cwd: root, encoding: "utf8" },
	);
	assert.equal(result.error, undefined);
	const diagnostics = result.stdout
		.split("\n")
		.filter((line) => line.startsWith(fixtures))
		.map((line) => {
			const match = FINDING.exec(line);
			assert.ok(match, line);
			const [, at, rule] = match;
			return `${at} ${rule}`;
		})
		.sort();
	assert.equal(
		result.status,
		diagnostics.length === 0 ? 0 : 1,
		result.stderr || result.stdout,
	);
	return diagnostics;
}

describe("anti-slop-hobo rules", () => {
	before(() => {
		scratch = mkdtempSync(join(tmpdir(), "hobo-anti-slop-hobo-"));
		fixtureConfig();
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

	it("rejects a test's compile that leaves its output folder to the tsconfig", () => {
		assert.deepEqual(findings("compile-into-dist.ts"), [
			"11 no-compile-into-dist-in-test",
			"12 no-compile-into-dist-in-test",
			"8 no-compile-into-dist-in-test",
		]);
		const tests = oxlintConfig.overrides?.find(
			(override) => override.rules?.[COMPILE_RULE] === "error",
		);
		assert.ok(tests, `no override enables ${COMPILE_RULE}`);
		assert.ok(tests.files.includes("**/test/**"));
		assert.ok(tests.files.includes("**/*.test.*"));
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

	it("rejects fetch and transport fakes that answer a path the package's pact records", () => {
		assert.deepEqual(findings(`${PROVIDER_FAKE}/rejected.test.ts`), [
			"10 no-handmade-provider-fake",
			"10 no-provider-double-without-pact",
			"15 no-handmade-provider-fake",
			"20 no-handmade-provider-fake",
			"20 no-provider-double-without-pact",
			"27 no-handmade-provider-fake",
			"34 no-handmade-provider-fake",
		]);
	});

	it("reads no pact outside the package that owns the suite", () => {
		const provider = join(root, fixtures, "provider-fake");
		const suite = "test/rejected.test.ts";
		const reports = (name: string) => {
			const { error, stdout } = spawnSync(
				join(root, "node_modules", ".bin", "oxlint"),
				[
					"-c",
					"oxlint.json",
					"--format=unix",
					"--threads=1",
					`${name}/${suite}`,
				],
				{ cwd: scratch, encoding: "utf8" },
			);
			assert.equal(error, undefined);
			assert.match(stdout, /no-provider-double-without-pact/u);
			return stdout.includes("(no-handmade-provider-fake)");
		};
		cpSync(provider, join(scratch, "owner"), { recursive: true });
		cpSync(join(provider, "package.json"), join(scratch, "other/package.json"));
		cpSync(join(provider, suite), join(scratch, "other", suite));
		cpSync(provider, join(scratch, "other/nested"), { recursive: true });
		assert.equal(reports("owner"), true);
		assert.equal(reports("other"), false);
	});

	it("retains independent provider double findings when the handmade fake rule accepts a suite", () => {
		assert.deepEqual(findings(`${PROVIDER_FAKE}/accepted.test.ts`), [
			"15 no-provider-double-without-pact",
			"20 no-provider-double-without-pact",
			"5 no-provider-double-without-pact",
		]);
		assert.deepEqual(findings(`${PROVIDER_FAKE}/pact-backed.test.ts`), [
			"7 no-provider-double-without-pact",
		]);
	});

	it("trusts a suite that imports a pact-backed support module, and only that one", () => {
		assert.deepEqual(findings(`${PROVIDER_FAKE}/support-backed.test.ts`), [
			"5 no-provider-double-without-pact",
		]);
		assert.deepEqual(findings(`${PROVIDER_FAKE}/support-unbacked.test.ts`), [
			"5 no-handmade-provider-fake",
			"5 no-provider-double-without-pact",
		]);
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

	it("rejects direct reads of the local receipt and the Yard deployment log", () => {
		assert.deepEqual(findings("deployment-records-rejected.ts"), [
			"10 no-direct-deployment-record-read",
			"15 no-direct-deployment-record-read",
			"18 no-direct-deployment-record-read",
			"2 no-direct-deployment-record-read",
			"22 no-direct-deployment-record-read",
			"3 no-direct-deployment-record-read",
		]);
	});

	it("accepts views that take DeploymentRecords and type-only imports", () => {
		assert.deepEqual(findings("deployment-records-accepted.ts"), []);
	});

	it("lets only the DeploymentRecords adapter and the deployment writers read the stores", () => {
		const allowed = oxlintConfig.overrides?.find(
			(override) =>
				override.rules?.["anti-slop-hobo/no-direct-deployment-record-read"] ===
				"off",
		);
		assert.deepEqual(allowed?.files, [
			"apps/cli/src/deployment-records-adapter.ts",
			"apps/cli/src/local-deployment.ts",
			"apps/cli/src/embedded-execution-yard.ts",
			"apps/cli/src/import-command.ts",
			"apps/cli/src/claim-command.ts",
			"apps/cli/src/erase-command.ts",
		]);
	});

	it("enables every other rule for production sources in the repository config", () => {
		const production = oxlintConfig.overrides?.find(
			(override) =>
				override.files.includes("packages/**/src/**") &&
				RULES.some((rule) => rule in (override.rules ?? {})),
		);
		assert.ok(production, "no override covers packages/**/src/**");
		const enabled = new Map(Object.entries(production.rules ?? {}));
		for (const rule of RULES.filter(
			(name) =>
				!name.endsWith("-read") &&
				name !== "anti-slop-hobo/no-lifo-global-restore",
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

	it("enables the provider fake rule for provider package tests", () => {
		const providers = oxlintConfig.overrides?.find((override) =>
			override.files.includes("packages/internal/providers/*/*/test/**"),
		);
		assert.ok(providers, "no override covers provider package tests");
		assert.equal(providers.rules?.[PROVIDER_FAKE_RULE], "error");
	});

	it("enables the deployment-record rule for the CLI sources that host the views", () => {
		const cli = oxlintConfig.overrides?.find(
			(override) =>
				override.rules?.["anti-slop-hobo/no-direct-deployment-record-read"] ===
				"error",
		);
		assert.deepEqual(cli?.files, ["apps/cli/src/**"]);
	});

	it("rejects every hand-made fetch or transport double in a file that replays no pact", () => {
		assert.deepEqual(
			findings("provider-double-rejected.ts"),
			["4", "5", "7", "13", "14", "16", "17"]
				.map((line) => `${line} no-provider-double-without-pact`)
				.sort(),
		);
	});

	it("accepts doubles beside a pact replay or pact helper, refusing guards and Worker handlers", () => {
		assert.deepEqual(findings("provider-double-accepted.ts"), []);
		assert.deepEqual(findings("provider-double-refusing.ts"), []);
		assert.deepEqual(findings("provider-double-helper.ts"), []);
	});

	it("accepts files that drive the real producer and doubles handed over as Worker service bindings", () => {
		assert.deepEqual(findings("provider-double-delegating.ts"), []);
		assert.deepEqual(findings("provider-double-binding.ts"), []);
		assert.deepEqual(findings("provider-double-producer.ts"), []);
	});

	it("accepts doubles that forward to a live provider through its SDK client", () => {
		assert.deepEqual(findings("provider-double-sdk-client.ts"), []);
	});

	it("still rejects scripted doubles that only call the SDK's functions", () => {
		assert.deepEqual(findings("provider-double-sdk-scripted.ts"), [
			"4 no-provider-double-without-pact",
			"7 no-provider-double-without-pact",
		]);
	});

	it("still rejects doubles that delegate to a local double or are never bound as a service", () => {
		assert.deepEqual(findings("provider-double-unbound.ts"), [
			"11 no-provider-double-without-pact",
			"15 no-provider-double-without-pact",
			"4 no-provider-double-without-pact",
			"7 no-provider-double-without-pact",
		]);
	});

	it("accepts doubles that forward each request to a real HTTP client", () => {
		assert.deepEqual(findings("provider-double-forwarding.ts"), []);
	});

	it("still rejects doubles whose fetch is a local function or a parameter", () => {
		assert.deepEqual(findings("provider-double-shadowed.ts"), [
			"11 no-provider-double-without-pact",
			"7 no-provider-double-without-pact",
			"9 no-provider-double-without-pact",
		]);
	});

	it("accepts doubles that call a handler the real producer built or one their caller passes in", () => {
		assert.deepEqual(findings("provider-double-built.ts"), []);
		assert.deepEqual(findings("provider-double-decorator.ts"), []);
	});

	it("rejects doubles returned from a function typed as fetch or HttpTransport", () => {
		assert.deepEqual(findings("provider-double-returned.ts"), [
			"10 no-provider-double-without-pact",
			"13 no-provider-double-without-pact",
			"8 no-provider-double-without-pact",
		]);
	});

	it("enables the pact rule for every provider test and test helper in the repository config", () => {
		const providerTests = oxlintConfig.overrides?.find(
			(override) =>
				override.files.includes(
					"packages/internal/providers/**/test/**/*.test.*",
				) &&
				override.files.includes(
					"packages/internal/providers/**/test/**/support/**",
				),
		);
		assert.ok(providerTests, "no override covers provider tests");
		assert.equal(providerTests.rules?.[PROVIDER_TEST_RULE], "error");
	});
});
