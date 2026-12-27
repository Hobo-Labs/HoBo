import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import fc from "fast-check";
import { NOT_NEEDED } from "../ci/ci-lanes.mts";
import {
	changesDependents,
	typecheckBuilds,
	typecheckClosure,
} from "../ci/typecheck-dependents.mts";
import { readWorkspace } from "../dev/build-workspace.mts";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree("**/package.json");

const module = pathToFileURL(resolve("scripts/ci/typecheck-dependents.mts"));
const installModule = pathToFileURL(
	resolve("scripts/ci/verification-install-scope.mts"),
);
const tsrs = resolve("node_modules/.bin/tsrs");

const workspaceAndChange = fc.integer({ min: 1, max: 12 }).chain((size) =>
	fc.record({
		packages: fc
			.tuple(
				...Array.from({ length: size }, (_, index) =>
					fc.subarray(Array.from({ length: index }, (_, i) => `p${i}`)),
				),
			)
			.map((edges) =>
				edges.map((dependencies, index) => ({
					name: `p${index}`,
					dir: `packages/p${index}`,
					dependencies,
				})),
			),
		changed: fc
			.uniqueArray(fc.tuple(fc.nat({ max: size - 1 }), fc.boolean()), {
				selector: ([index]) => index,
			})
			.map(
				(entries) =>
					new Map(
						entries.map(([index, spreads]) => [`packages/p${index}`, spreads]),
					),
			),
	}),
);

describe("type-check selection", () => {
	it("is the least set holding every changed package and every dependent whose inputs changed", () => {
		fc.assert(
			fc.property(workspaceAndChange, ({ packages, changed }) => {
				const selected = new Set(typecheckClosure(packages, changed));
				const altered = new Set<string>();
				for (const { name, dir, dependencies } of packages)
					if (
						changed.get(dir) ||
						dependencies.some((dependency) => altered.has(dependency))
					)
						altered.add(name);
				for (const { name, dir } of packages)
					assert.equal(
						selected.has(name),
						altered.has(name) || changed.has(dir),
						name,
					);
			}),
			{ seed: 7726, numRuns: 300 },
		);
	});

	it("keeps a change to test-only files inside its package unless the package exports one", () => {
		const buildExclusions = ["test/**", "**/*.test.ts"];
		const change = (paths: string[], exports: string[] = ["dist/index.d.ts"]) =>
			changesDependents({ paths, buildExclusions, exports });
		assert.equal(change(["test/a.test.ts", "src/b.test.ts"]), false);
		assert.equal(change(["test/a.test.ts", "src/b.ts"]), true);
		assert.equal(change(["test/a.test.ts"], ["test/support/world.ts"]), true);
		assert.equal(change([]), true);
	});

	it("builds a package's own output only where turbo.json declares the need", () => {
		const packages = readWorkspace();
		for (const name of [
			"@hobo/economics-calculator",
			"@hobo/economics-routing",
		])
			assert.ok(typecheckBuilds(packages, [name]).includes(name), name);
		const cli = typecheckBuilds(packages, ["@hobo/cli"]);
		assert.ok(cli.includes("@hobo/core"));
		assert.equal(cli.includes("@hobo/cli"), false);
	});
});

describe("a merge group that changes an exported signature", () => {
	let root = "";
	let base = "";
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	};
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	const evaluate = (source: string): readonly string[] =>
		JSON.parse(
			execFileSync(
				process.execPath,
				["--no-warnings", "--input-type=module", "-e", source],
				{ cwd: root, encoding: "utf8" },
			),
		);
	const selected = () =>
		evaluate(
			`import { selectTypechecks } from ${JSON.stringify(module.href)};
			console.log(JSON.stringify(selectTypechecks(${JSON.stringify(base)})));`,
		);
	const change = (files: Readonly<Record<string, string>>) => {
		git("checkout", "-q", "--detach", base);
		for (const [path, text] of Object.entries(files)) write(path, text);
		git("add", ".");
		git("commit", "-qm", "change");
	};
	const typechecks = (name: string) =>
		spawnSync(tsrs, ["--noEmit", "-p", "tsconfig.json"], {
			cwd: join(root, "packages/internal/core", name),
			encoding: "utf8",
		});

	before(() => {
		root = mkdtempSync(join(tmpdir(), "hobo-typecheck-dependents-"));
		write("package.json", '{"name":"root","private":true}\n');
		write(".gitignore", "node_modules\n");
		write("pnpm-workspace.yaml", "packages:\n  - packages/internal/core/*\n");
		write(
			"turbo.json",
			'{"tasks":{"typecheck":{"dependsOn":["^build"]},"build":{"inputs":["$TURBO_DEFAULT$","!test/**"]}}}\n',
		);
		write("test/setup/clock.ts", "export const now = () => 0;\n");
		write(
			"scripts/ci/lanes/typecheck-dependents.json",
			readFileSync("scripts/ci/lanes/typecheck-dependents.json", "utf8"),
		);
		const workspace = (
			name: string,
			dependencies: readonly string[],
			source: string,
		) => {
			const dir = `packages/internal/core/${name}`;
			write(
				`${dir}/package.json`,
				JSON.stringify({
					name: `@hobo/${name}`,
					type: "module",
					exports: { ".": "./src/index.ts" },
					dependencies: Object.fromEntries(
						dependencies.map((dependency) => [
							`@hobo/${dependency}`,
							"workspace:*",
						]),
					),
				}),
			);
			write(
				`${dir}/tsconfig.json`,
				'{"compilerOptions":{"noEmit":true,"strict":true,"module":"nodenext","types":[],"allowImportingTsExtensions":true},"include":["src","test"]}\n',
			);
			write(`${dir}/src/index.ts`, source);
			for (const dependency of dependencies) {
				const link = join(root, dir, "node_modules/@hobo", dependency);
				mkdirSync(dirname(link), { recursive: true });
				symlinkSync(join(root, "packages/internal/core", dependency), link);
			}
		};
		workspace(
			"journal",
			[],
			"export const readAll = (limit?: number) => limit ?? 0;\n",
		);
		workspace(
			"conformance",
			["journal"],
			'import { readAll } from "@hobo/journal";\nexport const rows = readAll();\n',
		);
		workspace(
			"reports",
			["conformance"],
			'import { rows } from "@hobo/conformance";\nexport const total = rows + 1;\n',
		);
		workspace("unrelated", [], "export const nothing = 0;\n");
		write(
			"packages/internal/core/unrelated/test/clock.ts",
			'import { now } from "../../../../../test/setup/clock.ts";\nexport const started = now();\n',
		);
		git("init", "-q");
		git("config", "user.name", "Test Fixture");
		git("config", "user.email", "ci@example.test");
		git("add", ".");
		git("commit", "-qm", "base");
		base = git("rev-parse", "HEAD");
	});
	after(() => rmSync(root, { recursive: true, force: true }));

	it("refuses the caller it breaks, which the changed-package filter accepts", () => {
		assert.equal(typechecks("conformance").status, 0);
		change({
			"packages/internal/core/journal/src/index.ts":
				"export const readAll = (limit: number) => limit;\n",
		});
		assert.deepEqual(selected(), [
			"@hobo/conformance",
			"@hobo/journal",
			"@hobo/reports",
		]);
		const filters = execFileSync(
			process.execPath,
			["--no-warnings", resolve("scripts/ci/affected-lanes.mts")],
			{
				cwd: root,
				encoding: "utf8",
				input: git("diff", "--name-only", base, "HEAD"),
			},
		);
		assert.equal(filters, "--filter=./packages/internal/core/journal\n");
		assert.equal(typechecks("journal").status, 0);
		const broken = typechecks("conformance");
		assert.notEqual(broken.status, 0);
		assert.match(`${broken.stdout}${broken.stderr}`, /TS2554/u);
	});

	it("selects a package that imports a changed file outside every package", () => {
		change({ "test/setup/clock.ts": "export const now = () => 1;\n" });
		assert.deepEqual(selected(), ["@hobo/unrelated"]);
	});

	it("selects nothing for documentation and every package for linked source or an unresolved base", () => {
		change({ "packages/internal/core/journal/README.md": "Journal\n" });
		assert.deepEqual(selected(), []);
		const scope = spawnSync(
			process.execPath,
			["--no-warnings", module.pathname, "scope", base],
			{ cwd: root },
		);
		assert.equal(scope.status, NOT_NEEDED);
		change({ "external/linked/package.json": "{}\n" });
		const everything = [
			"@hobo/conformance",
			"@hobo/journal",
			"@hobo/reports",
			"@hobo/unrelated",
		];
		assert.deepEqual(selected(), everything);
		const resolved = base;
		base = "0".repeat(40);
		try {
			assert.deepEqual(selected(), everything);
		} finally {
			base = resolved;
		}
	});

	it("installs the packages it checks and leaves the rest out", () => {
		change({
			"packages/internal/core/conformance/src/index.ts":
				'import { readAll } from "@hobo/journal";\nexport const rows = readAll(1);\n',
		});
		assert.deepEqual(
			evaluate(
				`import { verificationInstallDirs } from ${JSON.stringify(installModule.href)};
				const dirs = verificationInstallDirs({ planned: ["typecheck-dependents"] }, ${JSON.stringify(base)}, "merge_group");
				console.log(JSON.stringify([...dirs].sort()));`,
			),
			[
				".",
				"./packages/internal/core/conformance",
				"./packages/internal/core/journal",
				"./packages/internal/core/reports",
			],
		);
	});
});
