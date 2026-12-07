import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { matchesGlob, resolve } from "node:path";
import { describe, it } from "node:test";

import oxlintConfig from "../../oxlint.config.ts";
import { biomeEngine, slopEngine } from "../lib/lint-engines.mts";
import {
	isLinted,
	NOT_LINTED_DIRECTORIES,
	NOT_LINTED_FILES,
	NOT_LINTED_GLOBS,
	NOT_LINTED_PATHS,
} from "../lib/lint-scope.mts";

const root = resolve(import.meta.dirname, "../..");
const tracked = execFileSync("git", ["ls-files"], {
	cwd: root,
	encoding: "utf8",
})
	.split("\n")
	.filter((file) => file !== "");

describe("lint scope", () => {
	it("gives Biome the same exclusions as the lint lane", () => {
		const biome = JSON.parse(readFileSync(`${root}/biome.json`, "utf8"));
		assert.deepEqual(biome.files.includes, [
			"**",
			...NOT_LINTED_PATHS.map((path) => `!${path}`),
			...NOT_LINTED_DIRECTORIES.map((directory) => `!**/${directory}`),
			...NOT_LINTED_FILES.map((file) => `!**/${file}`),
		]);
	});

	it("names only paths that exist, and leaves gitignored files to git", () => {
		const biome = JSON.parse(readFileSync(`${root}/biome.json`, "utf8"));
		assert.deepEqual(biome.vcs, {
			enabled: true,
			clientKind: "git",
			useIgnoreFile: true,
		});
		for (const path of NOT_LINTED_PATHS.filter((entry) =>
			entry.startsWith("examples/"),
		))
			assert.ok(
				tracked.some((file) => file.startsWith(`${path}/`)),
				path,
			);
		for (const file of NOT_LINTED_FILES.filter(
			(entry) => entry.startsWith("examples/") || entry.startsWith("apps/"),
		))
			assert.ok(tracked.includes(file), file);
	});

	it("gives Oxlint the same exclusions as the lint lane", () => {
		assert.deepEqual(oxlintConfig.ignorePatterns, NOT_LINTED_GLOBS);
		for (const file of tracked.filter(slopEngine("oxlint", []).selects))
			assert.equal(
				isLinted(file),
				!NOT_LINTED_GLOBS.some((glob) => matchesGlob(file, glob)),
				file,
			);
	});

	it("leaves out generated, vendored and copied files, and test corpora", () => {
		for (const file of [
			".claude/skills/tdd/SKILL.ts",
			".github/skills/impeccable/scripts/live.mjs",
			"packages/core/kernel/src/_generated/manifest_pb.ts",
			"packages/runtime/wit/src/generated/sdk/sdk.d.ts",
			"packages/fleet/core/contracts/api.snapshot.d.ts",
			"examples/convex-swaghaus/src/App.tsx",
			"tools/oxlint/anti-slop/index.ts",
			"scripts/test/fixtures/fleet-vocabulary/rule-1/docs/example.ts",
			"examples/try-site/.hobo/state.ts",
			"examples/wasp-opensaas/app/src/landing-page/LandingPage.tsx",
			"examples/wasp-opensaas/app/src/client/components/ui/button.tsx",
			"apps/ci/src/eff-long-wordlist.ts",
			"package.json",
		])
			assert.equal(isLinted(file), false, file);
	});

	it("lints every hand-written source tree, wherever it lives", () => {
		for (const file of [
			".github/actions/hobo-checkout/repo-checkout.mts",
			"deploy/release/train.delivery.ts",
			"media/src/lib/url.ts",
			"oxlint.config.ts",
			"vitest.config.ts",
			"examples/wasp-opensaas/app/src/client/App.tsx",
			"examples/wasp-opensaas/app/src/admin/dashboards/messages/MessagesPage.tsx",
			"examples/wasp-opensaas/app/test/messages.test.ts",
			"examples/wasp-opensaas/app/worker.js",
			"scripts/test/fixtures/provider-region-scope.ts",
			"packages/core/kernel/src/index.ts",
			"apps/relay/src/_generated-assets/relay-assets.ts",
		])
			assert.equal(isLinted(file), true, file);
	});

	it("selects for each engine exactly the files Biome processes", () => {
		const sample = [
			"oxlint.config.ts",
			"media/src/lib/url.ts",
			"apps/site/src/styles/global.css",
			"biome.json",
			"apps/relay/src/_generated-assets/relay-assets.ts",
			"examples/convex-swaghaus/vite.config.ts",
			"scripts/test/fixtures/fleet-vocabulary/rule-1/docs/example.ts",
			"packages/fleet/core/contracts/api.snapshot.d.ts",
		].filter((file) => tracked.includes(file));
		const biome = biomeEngine(root, tracked);
		const result = spawnSync(
			`${root}/node_modules/.bin/biome`,
			[
				"check",
				"--verbose",
				"--files-ignore-unknown=true",
				"--no-errors-on-unmatched",
				"--max-diagnostics=0",
				...sample,
			],
			{ cwd: root, encoding: "utf8" },
		);
		const processed = [
			...`${result.stdout}${result.stderr}`.matchAll(/^ {2}- (\S+)$/gmu),
		]
			.map((match) => match[1])
			.filter((file) => file !== "biome.json")
			.sort();
		assert.deepEqual(processed, sample.filter(biome.selects).sort());
		const slop = slopEngine("oxlint", tracked);
		assert.deepEqual(
			sample.filter(slop.selects),
			sample.filter(
				(file) => /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file) && isLinted(file),
			),
		);
	});
});
