import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deltaOf, staleBase, staleReasons } from "../ci/stale-base.mts";

const PACKAGES = new Set([
	"packages/internal/ci/core/package.json",
	"packages/internal/providers/secrets/bitwarden/package.json",
	"apps/cli/package.json",
	"apps/site/package.json",
]);
const exists = (path: string) => PACKAGES.has(path);
const delta = (...paths: string[]) => deltaOf(paths, exists);

describe("stale base", () => {
	it("lets a pull request queue when the base changed only packages it does not change", () => {
		assert.deepEqual(
			staleReasons(
				delta("apps/cli/src/index.ts"),
				delta("packages/internal/ci/core/src/fleet/fleet-decisions.ts"),
			),
			[],
		);
		assert.deepEqual(
			staleReasons(delta("docs/ci/lanes.md"), delta("apps/cli/src/index.ts")),
			[],
		);
	});

	it("refuses when the base changed a package the pull request also changes", () => {
		assert.deepEqual(
			staleReasons(
				delta("packages/internal/ci/core/test/support/fixture.ts"),
				delta("packages/internal/ci/core/test/fleet-store-conformance.test.ts"),
			),
			["the base changed packages/internal/ci/core, which it also changes"],
		);
	});

	it("refuses when either side changed a workspace-wide input", () => {
		assert.match(
			staleReasons(
				delta("tsconfig.base.json"),
				delta("apps/cli/src/index.ts"),
			).join("\n"),
			/the base changed a workspace-wide input/u,
		);
		assert.match(
			staleReasons(
				delta("apps/cli/src/index.ts"),
				delta("tsconfig.base.json"),
			).join("\n"),
			/the pull request changes a workspace-wide input/u,
		);
	});

	it("refuses linted code queued after the base changed a lint rule", () => {
		assert.deepEqual(
			staleReasons(
				delta("tools/oxlint/anti-slop-hobo/rules/no-tagged-digest-image.ts"),
				delta(
					"packages/internal/providers/secrets/bitwarden/test/support/pact-world.ts",
				),
			),
			["the base changed the lint rules or their configuration"],
		);
		assert.deepEqual(
			staleReasons(delta("oxlint.config.ts"), delta("docs/ci/lanes.md")),
			[],
		);
	});

	it("refuses a lint rule change queued after the base changed linted files", () => {
		assert.deepEqual(
			staleReasons(
				delta("apps/cli/src/index.ts"),
				delta("tools/oxlint/anti-slop-hobo/rules/no-tagged-digest-image.ts"),
			),
			[
				"the pull request changes the lint rules or their configuration and the base changed linted files",
			],
		);
		assert.deepEqual(
			staleReasons(delta("docs/ci/lanes.md"), delta("biome.json")),
			[],
		);
	});

	it("checks both directions using each engine's source and configuration paths", () => {
		for (const [input, file] of [
			["oxlint.config.ts", "vitest.config.ts"],
			["scripts/lib/lint-engines.mts", "apps/cli/src/index.ts"],
			[
				"scripts/lib/lint-scope.mts",
				".github/actions/hobo-checkout/repo-checkout.mts",
			],
			["apps/site/biome.jsonc", "apps/site/src/styles/global.css"],
			["scripts/lib/lint-run.mts", "deploy/release/train.delivery.ts"],
		] as const) {
			for (const [a, b] of [
				[input, file],
				[file, input],
			] as const) {
				assert.match(
					staleReasons(delta(a), delta(b)).join(" "),
					/lint rules/u,
					`${a} / ${b}`,
				);
			}
		}
	});
	it("ignores files outside the affected engine's scope in both directions", () => {
		for (const file of [
			"apps/site/README.md",
			"_generated/foo.ts",
			"apps/site/src/_generated/foo.ts",
			"apps/site/src/styles/global.css",
		]) {
			const config = delta("oxlint.config.ts");
			assert.deepEqual(staleReasons(config, delta(file)), [], file);
			assert.deepEqual(staleReasons(delta(file), config), [], file);
		}
	});
	it("refuses a whole-tree guard test change checked before the base changed any file", () => {
		const removedLiteral = delta(
			"packages/internal/providers/ci/gh-actions/test/cli-docker-driver.test.ts",
		);
		const editedAllowances = delta(
			"scripts/ci/README.md",
			"scripts/ci/dependent-tests.mts",
			"scripts/test/dependent-tests.test.ts",
			"test/fixture-paths-at-root.test.ts",
		);
		assert.deepEqual(staleReasons(removedLiteral, editedAllowances), [
			"the pull request changes test/fixture-paths-at-root.test.ts, which scans every tracked file, and the base changed files",
		]);
		assert.deepEqual(staleReasons(editedAllowances, removedLiteral), [
			"the base changed test/fixture-paths-at-root.test.ts, which scans every tracked file",
		]);
		assert.deepEqual(staleReasons(delta(), editedAllowances), []);
		assert.deepEqual(
			staleReasons(
				removedLiteral,
				delta("scripts/ci/README.md", "scripts/test/dependent-tests.test.ts"),
			),
			[],
		);
	});
});

describe("common ancestor", () => {
	const base = "a".repeat(40);
	const head = "b".repeat(40);
	const group = "c".repeat(40);
	const fork = "d".repeat(40);
	const nul = (...files: string[]) => files.map((file) => `${file}\0`).join("");
	const fake =
		(
			options: {
				shallow?: boolean;
				forks?: string;
				drift?: string;
				pull?: string;
				merged?: string;
				globs?: string;
			} = {},
		) =>
		(...args: string[]) => {
			const cmd = args[0];
			if (cmd === "rev-parse") return options.shallow ? "true" : "false";
			if (cmd === "merge-base") {
				assert.deepEqual(args.slice(1), [
					"--all",
					"--end-of-options",
					base,
					head,
				]);
				return options.forks ?? fork;
			}
			if (cmd === "diff") {
				for (const arg of [
					"--name-only",
					"--no-renames",
					"--ignore-submodules=none",
					"-z",
				])
					assert(args.includes(arg));
				const target = args.at(-2);
				if (target === base) return options.drift ?? nul("apps/cli/a.ts");
				if (target === head) return options.pull ?? nul("apps/cli/b.ts");
				if (target === group) return options.merged ?? nul("apps/cli/b.ts");
			}
			if (cmd === "ls-tree") return nul(...PACKAGES);
			if (cmd === "cat-file")
				return (
					options.globs ??
					'packages:\n  - "apps/*"\n  - "packages/internal/ci/*"\n'
				);
			throw new Error(`Unexpected Git call ${args.join(" ")}`);
		};
	it("uses the base tree for package ownership and includes the effective group change", () => {
		const pull = nul("packages/internal/ci/core/b.ts");
		assert.deepEqual(staleBase(fake({ pull }), base, head), []);
		assert.match(
			staleBase(
				fake({ pull, merged: nul("apps/cli/b.ts") }),
				base,
				head,
				group,
			).join(" "),
			/apps\/cli/u,
		);
		assert.match(staleBase(fake(), base, head, group).join(" "), /apps\/cli/u);
	});
	it("accepts a refreshed head and an unrelated change", () => {
		assert.deepEqual(staleBase(fake({ forks: base }), base, head), []);
		assert.deepEqual(
			staleBase(fake({ drift: nul("docs/README.md") }), base, head),
			[],
		);
	});
	it("refuses missing, shallow or ambiguous history", () => {
		assert.throws(() => staleBase(fake(), "HEAD", head), /immutable/u);
		assert.throws(
			() => staleBase(fake({ shallow: true }), base, head),
			/full history/u,
		);
		for (const forks of ["", `${fork}\n${head}`])
			assert.throws(
				() => staleBase(fake({ forks }), base, head),
				/one common ancestor/u,
			);
		assert.throws(
			() =>
				staleBase(
					() => {
						throw new Error("missing commit");
					},
					base,
					head,
				),
			/missing commit/u,
		);
	});
	it("refuses incomplete diffs and unreadable ownership", () => {
		assert.throws(
			() => staleBase(fake({ pull: "apps/cli/c.ts" }), base, head),
			/Incomplete/u,
		);
		assert.throws(
			() => staleBase(fake({ pull: nul(" ") }), base, head),
			/ambiguous/u,
		);
		assert.throws(() => staleBase(fake({ globs: "" }), base, head), /globs/u);
		assert.match(
			staleBase(fake({ pull: nul("pnpm-workspace.yaml") }), base, head).join(
				" ",
			),
			/workspace definition/u,
		);
	});
});
