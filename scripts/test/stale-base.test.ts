import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import fc from "fast-check";
import {
	affectedLanes,
	packageLaneGlobs,
	type ReadRootFile,
} from "../ci/affected-lanes.mts";
import {
	deltaOf,
	localHistory,
	overlapOf,
	rootFileAt,
	staleBase,
} from "../ci/stale-base.mts";
import {
	REPO_SCAN_NODE_TESTS,
	REPO_SCAN_VITEST_TESTS,
} from "../lib/repo-scan-tests.ts";

const PACKAGES = new Set([
	"packages/internal/ci/core/package.json",
	"packages/internal/providers/secrets/bitwarden/package.json",
	"packages/internal/providers/secrets/infisical/package.json",
	"apps/cli/package.json",
	"apps/site/package.json",
]);
const exists = (path: string) => PACKAGES.has(path);
const inputs = (readRootFile: ReadRootFile) => ({
	exists,
	globs: packageLaneGlobs(),
	packageDir: (name: string) => (name === "@hobo/cli" ? "apps/cli" : undefined),
	readRootFile,
});
const unreadable: ReadRootFile = () => undefined;
const delta = (...paths: string[]) => deltaOf(paths, inputs(unreadable));
const QUEUES = { refusals: [], shared: [] };
const validates = (...shared: string[]) => ({ refusals: [], shared });

describe("stale base", () => {
	it("lets a pull request queue when the base changed only packages it does not change", () => {
		assert.deepEqual(
			overlapOf(
				delta("apps/cli/src/index.ts"),
				delta("packages/internal/ci/core/src/fleet/fleet-decisions.ts"),
			),
			QUEUES,
		);
		assert.deepEqual(
			overlapOf(delta("docs/ci/lanes.md"), delta("apps/cli/src/index.ts")),
			QUEUES,
		);
	});

	it("names the package both sides changed so the merge group validates it", () => {
		assert.deepEqual(
			overlapOf(
				delta("packages/internal/ci/core/test/support/fixture.ts"),
				delta("packages/internal/ci/core/test/fleet-store-conformance.test.ts"),
			),
			validates("packages/internal/ci/core"),
		);
	});

	it("refuses when either side changed a workspace-wide input", () => {
		assert.match(
			overlapOf(
				delta("tsconfig.base.json"),
				delta("apps/cli/src/index.ts"),
			).refusals.join("\n"),
			/the base changed a workspace-wide input/u,
		);
		assert.match(
			overlapOf(
				delta("apps/cli/src/index.ts"),
				delta("tsconfig.base.json"),
			).refusals.join("\n"),
			/the pull request changes a workspace-wide input/u,
		);
	});

	it("queues a lint rule change, which the merge group runs on the merged tree", () => {
		for (const rules of [
			"oxlint.config.ts",
			"tools/oxlint/anti-slop-hobo/rules/no-tagged-digest-image.ts",
			"scripts/lib/lint-scope.mts",
			".editorconfig",
			"biome.json",
			"biome.jsonc",
		]) {
			const linted = delta("apps/cli/src/index.ts", "vitest.config.ts");
			assert.deepEqual(overlapOf(linted, delta(rules)), QUEUES, rules);
			assert.deepEqual(overlapOf(delta(rules), linted), QUEUES, rules);
		}
	});
	it("treats a package's own lint configuration as that package", () => {
		assert.deepEqual(
			overlapOf(
				delta("apps/site/biome.jsonc"),
				delta("apps/site/src/styles/global.css"),
			),
			validates("apps/site"),
		);
	});
	it("queues #6626's pacts after main changed linted files in other packages", () => {
		const infisical = "packages/internal/providers/secrets/infisical";
		const pact = delta(`${infisical}/contracts/pacts/infisical-api.pact.json`);
		const elsewhere = delta(
			"packages/internal/providers/secrets/bitwarden/test/client.test.ts",
			"scripts/ci/stale-base.mts",
		);
		assert.deepEqual(overlapOf(elsewhere, pact), QUEUES);
		assert.deepEqual(overlapOf(pact, elsewhere), QUEUES);
		const ownTest = delta(`${infisical}/test/client.test.ts`);
		const shared = validates(infisical);
		assert.deepEqual(overlapOf(ownTest, pact), shared);
		assert.deepEqual(overlapOf(pact, ownTest), shared);
	});
	const scans = [...REPO_SCAN_VITEST_TESTS, ...REPO_SCAN_NODE_TESTS];
	it("queues a whole-tree test change, which the merge group runs on the merged tree", () => {
		const removedLiteral = delta(
			"packages/internal/providers/ci/gh-actions/test/cli-docker-driver.test.ts",
		);
		const editedScans = delta("scripts/ci/README.md", ...scans);
		assert.deepEqual(overlapOf(removedLiteral, editedScans), QUEUES);
		assert.deepEqual(overlapOf(editedScans, removedLiteral), QUEUES);
	});
	it("keeps every other overlap when either side also changes whole-tree tests or lint rules", () => {
		const paths = fc.uniqueArray(
			fc.constantFrom(
				"apps/cli/src/index.ts",
				"apps/cli/package.json",
				"packages/internal/ci/core/test/support/fixture.ts",
				"pnpm-lock.yaml",
				"tsconfig.base.json",
				"docs/ci/lanes.md",
			),
		);
		const edits = fc.subarray([...scans, "oxlint.config.ts", "biome.json"]);
		let refused = 0;
		fc.assert(
			fc.property(paths, paths, edits, edits, (base, pull, onBase, onPull) => {
				const without = overlapOf(delta(...base), delta(...pull));
				if (without.refusals.length > 0) refused += 1;
				assert.deepEqual(
					overlapOf(delta(...base, ...onBase), delta(...pull, ...onPull)),
					without,
				);
			}),
			{ seed: 1257 },
		);
		assert.ok(refused > 0);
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
		assert.deepEqual(staleBase(fake({ pull }), base, head), QUEUES);
		assert.deepEqual(
			staleBase(
				fake({ pull, merged: nul("apps/cli/b.ts") }),
				base,
				head,
				group,
			),
			validates("apps/cli"),
		);
		assert.deepEqual(
			staleBase(fake(), base, head, group),
			validates("apps/cli"),
		);
	});
	it("accepts a refreshed head and an unrelated change", () => {
		assert.deepEqual(staleBase(fake({ forks: base }), base, head), QUEUES);
		assert.deepEqual(
			staleBase(fake({ drift: nul("docs/README.md") }), base, head),
			QUEUES,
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
			staleBase(
				fake({ pull: nul("pnpm-workspace.yaml") }),
				base,
				head,
			).refusals.join(" "),
			/workspace-wide input changed: pnpm-workspace\.yaml/u,
		);
	});
});

describe("root configuration contents", () => {
	const from = "a".repeat(40);
	const to = "b".repeat(40);
	const roots = ["package.json", "turbo.json"] as const;
	type Roots = Readonly<Record<(typeof roots)[number], string>>;
	const contents = fc.record({
		"package.json": fc.oneof(
			fc
				.record({
					scripts: fc.record({ "test:root": fc.constantFrom("a", "b") }),
					packageManager: fc.constantFrom("pnpm@10", "pnpm@11"),
				})
				.map((manifest) => JSON.stringify(manifest)),
			fc.constant("{"),
		),
		"turbo.json": fc.oneof(
			fc
				.record({
					globalEnv: fc.constantFrom([], ["CI"]),
					tasks: fc.dictionary(
						fc.constantFrom("build", "//#test:root", "@hobo/cli#test"),
						fc.record({ cache: fc.boolean() }),
					),
				})
				.map((config) => JSON.stringify(config)),
			fc.constant("{"),
		),
	});
	const agrees = (readerOf: (base: Roots, head: Roots) => ReadRootFile) =>
		fc.property(
			contents,
			contents,
			fc.subarray([...roots, "apps/site/a.ts", "docs/a.md"], { minLength: 1 }),
			(base, head, changed) => {
				const selected = affectedLanes(
					changed,
					exists,
					packageLaneGlobs(),
					(path, side) =>
						path === "package.json" || path === "turbo.json"
							? (side === "base" ? base : head)[path]
							: undefined,
					inputs(unreadable).packageDir,
				);
				const checked = deltaOf(changed, inputs(readerOf(base, head)));
				assert.equal(
					checked.everything,
					selected.mode === "all" ? selected.reason : undefined,
				);
				assert.deepEqual(
					[...checked.packages].map((dir) => `--filter=./${dir}`),
					selected.mode === "filtered" ? selected.filters : [],
				);
			},
		);

	it("classifies a diff exactly as lane selection does", () => {
		fc.assert(
			agrees((base, head) =>
				rootFileAt(
					(...args) => {
						const [commit, path] = String(args[2]).split(":");
						assert.deepEqual(args.slice(0, 2), ["cat-file", "blob"]);
						assert.ok(commit === from || commit === to);
						assert.ok(path === "package.json" || path === "turbo.json");
						return (commit === from ? base : head)[path];
					},
					from,
					to,
					() => undefined,
				),
			),
		);
	});

	it("finds the disagreement when the contents are not read", () => {
		assert.equal(fc.check(agrees(() => unreadable)).failed, true);
	});
});

describe("drift in a partial clone", () => {
	const CONTRACT =
		"packages/internal/providers/ci/gh-actions/test/hosted-control.test.ts";
	let dir = "";
	let origin = "";
	let clone = "";
	let fork = "";
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
	);
	const git = (...args: string[]) =>
		execFileSync(
			"git",
			["-c", "user.name=lane", "-c", "user.email=lane@localhost", ...args],
			{ cwd: origin, encoding: "utf8", env },
		).trim();
	const commit = (from: string, files: Readonly<Record<string, string>>) => {
		if (from) git("checkout", "--quiet", "--detach", from);
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(origin, path)), { recursive: true });
			writeFileSync(join(origin, path), text);
		}
		git("add", "--all");
		git("commit", "--quiet", "-m", "change");
		return git("rev-parse", "HEAD");
	};
	const manifest = (testRoot: string, extra = {}) =>
		JSON.stringify({ scripts: { "test:root": testRoot }, ...extra });
	const turbo = (dependsOn: string[], tasks = {}) =>
		JSON.stringify({ tasks: { "//#test:root": { dependsOn }, ...tasks } });
	const partialClone = (base: string, head: string) => {
		git("update-ref", "refs/heads/main", base);
		git("update-ref", "refs/heads/pull", head);
		rmSync(clone, { recursive: true, force: true });
		execFileSync(
			"git",
			["clone", "--quiet", "--filter=blob:none", `file://${origin}`, clone],
			{ env },
		);
		return localHistory(clone);
	};

	before(() => {
		dir = mkdtempSync(join(tmpdir(), "hobo-stale-base-"));
		origin = join(dir, "origin");
		clone = join(dir, "clone");
		mkdirSync(origin);
		git("init", "--quiet", "--initial-branch=main");
		git("config", "uploadpack.allowFilter", "true");
		git("config", "uploadpack.allowAnySHA1InWant", "true");
		fork = commit("", {
			"pnpm-workspace.yaml":
				'packages:\n  - "packages/internal/providers/ci/*"\n  - "apps/*"\n',
			"package.json": manifest("build --filter=@hobo/iac-alchemy"),
			"turbo.json": turbo(["@hobo/iac-alchemy#build"]),
			"apps/cli/package.json": JSON.stringify({ name: "@hobo/cli" }),
			"packages/internal/providers/ci/gh-actions/package.json": JSON.stringify({
				name: "@hobo/ci-gh-actions",
			}),
			[CONTRACT]: "before\n",
		});
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	it("queues #6609 after the root script and root task changes of #6610", () => {
		const base = commit(fork, {
			"package.json": manifest(
				"build --filter=@hobo/iac-alchemy --filter=@hobo/yard-cloudflare",
			),
			"turbo.json": turbo([
				"@hobo/iac-alchemy#build",
				"@hobo/yard-cloudflare#build",
			]),
		});
		const head = commit(fork, { [CONTRACT]: "after\n" });
		const history = partialClone(base, head);
		assert.deepEqual(staleBase(history, base, head), QUEUES);
		assert.match(
			staleBase(
				(...args) => {
					if (args[2] === `${fork}:package.json`) throw new Error("missing");
					return history(...args);
				},
				base,
				head,
			).refusals.join(),
			/workspace-wide input \(workspace-wide input changed: package\.json\)/u,
		);
	});

	it("still refuses a changed toolchain pin and a changed shared task", () => {
		const head = commit(fork, { [CONTRACT]: "after\n" });
		for (const files of [
			{
				"package.json": manifest("build --filter=@hobo/iac-alchemy", {
					packageManager: "pnpm@11",
				}),
			},
			{ "turbo.json": turbo(["@hobo/iac-alchemy#build"], { build: {} }) },
		]) {
			const base = commit(fork, files);
			assert.match(
				staleBase(partialClone(base, head), base, head).refusals.join(),
				/workspace-wide input/u,
			);
		}
	});

	it("maps a package task to its directory in the base tree", () => {
		const base = commit(fork, {
			"turbo.json": turbo(["@hobo/iac-alchemy#build"], {
				"@hobo/ci-gh-actions#test": {},
			}),
		});
		for (const [path, expected] of [
			[CONTRACT, validates("packages/internal/providers/ci/gh-actions")],
			["apps/cli/a.ts", QUEUES],
		] as const) {
			const head = commit(fork, { [path]: "after\n" });
			assert.deepEqual(
				staleBase(partialClone(base, head), base, head),
				expected,
			);
		}
	});

	describe("a locked dependency change", () => {
		const WORKSPACE =
			'packages:\n  - "packages/internal/providers/ci/*"\n  - "apps/*"\n';
		const ACTIONS = "packages/internal/providers/ci/gh-actions";
		const locked = (cli: string, actions: string, root = "1.0.0") =>
			[
				"lockfileVersion: '9.0'",
				"importers:",
				...[
					[".", "tool", root],
					["apps/cli", "left", cli],
					[ACTIONS, "right", actions],
				].flatMap(([dir, name, version]) => [
					`  ${dir}:`,
					"    dependencies:",
					`      ${name}:`,
					`        specifier: ${version}`,
					`        version: ${version}`,
				]),
				"packages:",
				...[`left@${cli}`, `right@${actions}`, `tool@${root}`].flatMap(
					(key) => [
						`  ${key}:`,
						`    resolution: {integrity: sha512-${key}}`,
						...(key.startsWith("tool") ? ["    hasBin: true"] : []),
					],
				),
				"snapshots:",
				...[`left@${cli}`, `right@${actions}`, `tool@${root}`].map(
					(key) => `  ${key}: {}`,
				),
				"",
			].join("\n");
		const overridden = `${WORKSPACE}overrides:\n  left: 2.0.0\n`;
		let parent = "";
		const verdict = (
			base: Readonly<Record<string, string>>,
			head: Readonly<Record<string, string>>,
		) => {
			const [a, b] = [commit(parent, base), commit(parent, head)];
			const { refusals, shared } = staleBase(partialClone(a, b), a, b);
			return [...refusals, ...shared].join();
		};
		before(() => {
			parent = commit(fork, {
				"pnpm-lock.yaml": locked("1.0.0", "1.0.0"),
				"apps/cli/left.ts": 'import "left";\n',
				[`${ACTIONS}/right.ts`]: 'import "right";\n',
			});
		});

		it("queues an override that reaches only packages the other side leaves alone", () => {
			const update = {
				"pnpm-lock.yaml": locked("2.0.0", "1.0.0"),
				"pnpm-workspace.yaml": overridden,
			};
			const edit = { [CONTRACT]: "after\n" };
			assert.equal(verdict(edit, update), "");
			assert.equal(verdict(update, edit), "");
		});

		it("names a package whose locked dependencies change while the other side edits it", () => {
			const update = {
				"pnpm-lock.yaml": locked("1.0.0", "2.0.0"),
				"apps/cli/a.ts": "after\n",
			};
			const edit = { [CONTRACT]: "after\n" };
			for (const reason of [verdict(edit, update), verdict(update, edit)])
				assert.match(
					reason,
					/^packages\/internal\/providers\/ci\/gh-actions$/u,
				);
		});

		it("refuses a workspace setting, a root command or an unreadable lockfile", () => {
			for (const update of [
				{ "pnpm-workspace.yaml": `${WORKSPACE}linkWorkspacePackages: true\n` },
				{ "pnpm-workspace.yaml": WORKSPACE.replace('  - "apps/*"\n', "") },
				{ "pnpm-lock.yaml": locked("1.0.0", "1.0.0", "2.0.0") },
				{ "pnpm-lock.yaml": "importers: {}\n" },
			])
				assert.match(
					verdict({ [CONTRACT]: "after\n" }, update),
					/workspace-wide input/u,
					JSON.stringify(update),
				);
		});
	});

	it("counts a package the pull request adds as that package alone", () => {
		const added = {
			"apps/new/package.json": JSON.stringify({ name: "@hobo/new" }),
			"apps/new/a.ts": "new\n",
		};
		const head = commit(fork, added);
		const unrelated = commit(fork, { [CONTRACT]: "after\n" });
		assert.deepEqual(
			staleBase(partialClone(unrelated, head), unrelated, head),
			QUEUES,
		);
		const sameSlot = commit(fork, { ...added, "apps/new/a.ts": "other\n" });
		assert.deepEqual(
			staleBase(partialClone(sameSlot, head), sameSlot, head),
			validates("apps/new"),
		);
		const both = commit(fork, { ...added, [CONTRACT]: "pull\n" });
		assert.deepEqual(
			staleBase(partialClone(unrelated, both), unrelated, both),
			validates("packages/internal/providers/ci/gh-actions"),
		);
	});

	it("never reports no overlap for a package either side removes while the other changes packages", () => {
		const edited = commit(fork, { "apps/cli/a.ts": "after\n" });
		const other = commit(fork, { [CONTRACT]: "after\n" });
		git("checkout", "--quiet", "--detach", fork);
		git("rm", "--quiet", "-r", "apps/cli");
		git("commit", "--quiet", "-m", "remove");
		const removed = git("rev-parse", "HEAD");
		for (const [base, head] of [
			[removed, edited],
			[removed, other],
			[edited, removed],
		] as const)
			assert.notDeepEqual(
				staleBase(partialClone(base, head), base, head),
				QUEUES,
				`${base} / ${head}`,
			);
	});

	it("queues #6656 after #6646 added root import names, refusing any other import edit", () => {
		const withImports = (imports: Readonly<Record<string, string>>) => ({
			"package.json": manifest("build", { imports }),
		});
		const verdict = (
			before: Readonly<Record<string, string>>,
			after: Readonly<Record<string, string>>,
		) => {
			const from = commit(fork, withImports(before));
			const base = commit(from, withImports(after));
			const head = commit(from, { [CONTRACT]: "after\n" });
			const { refusals, shared } = staleBase(
				partialClone(base, head),
				base,
				head,
			);
			return [...refusals, ...shared].join();
		};
		const core = { "#hobo/core": "./core.ts" };
		const order = { ...core, "#hobo/core/order": "./order.ts" };
		assert.equal(verdict({}, core), "");
		assert.equal(verdict(core, order), "");
		for (const [before, after] of [
			[order, core],
			[core, { "#hobo/core": "./other.ts" }],
			[core, { ...core, "#hobo/*": "./*.ts" }],
			[{ "#hobo/*": "./*.ts" }, { "#hobo/*": "./*.ts", ...core }],
		] as const)
			assert.match(
				verdict(before, after),
				/workspace-wide input changed: package\.json/u,
			);
	});

	describe("a root workspace link added on main", () => {
		const NAME = "@hobo/yard-cloudflare";
		const YARD = "packages/internal/providers/cloud/cloudflare-yard";
		const lock = (links: readonly string[], rest = "4.0.0") =>
			[
				"lockfileVersion: '9.0'",
				"",
				"importers:",
				"",
				"  .:",
				"    devDependencies:",
				...["@hobo/core", ...links].flatMap((name) => [
					`      '${name}':`,
					"        specifier: workspace:*",
					`        version: link:${name}`,
				]),
				"",
				"  apps/cli:",
				"    dependencies:",
				`      zod: ${rest}`,
				"",
			].join("\n");
		const linked = (devDependencies: Readonly<Record<string, string>>) =>
			manifest("build", {
				devDependencies: { "@hobo/core": "workspace:*", ...devDependencies },
			});
		const start = (files: Readonly<Record<string, string>> = {}) =>
			commit(fork, {
				"pnpm-workspace.yaml":
					'packages:\n  - "packages/internal/providers/ci/*"\n  - "packages/internal/providers/cloud/*"\n  - "apps/*"\n',
				"package.json": linked({}),
				"pnpm-lock.yaml": lock([]),
				[`${YARD}/package.json`]: JSON.stringify({ name: NAME }),
				"apps/cli/package.json": JSON.stringify({
					name: "@hobo/cli",
					dependencies: { [NAME]: "workspace:*" },
				}),
				"apps/cli/declared.ts": `import "${NAME}";\n`,
				"apps/site/package.json": JSON.stringify({ name: "@hobo/site" }),
				"apps/site/undeclared.ts": `import "${NAME}/catalog";\n`,
				...files,
			});
		const reasons = (
			from: string,
			drift: Readonly<Record<string, string>>,
			pull: string,
		) => {
			const base = commit(from, drift);
			const head = commit(from, { [pull]: "after\n" });
			const { refusals, shared } = staleBase(
				partialClone(base, head),
				base,
				head,
			);
			return [...refusals, ...shared].join();
		};
		const added = {
			"package.json": linked({ [NAME]: "workspace:*" }),
			"pnpm-lock.yaml": lock([NAME]),
		};

		it("queues #6609 after #6610, which linked a package #6609 does not name", () => {
			const from = start();
			assert.equal(reasons(from, added, CONTRACT), "");
			assert.equal(reasons(from, added, "apps/cli/a.ts"), "");
		});

		it("refuses a package that names the link without declaring it", () => {
			assert.match(reasons(start(), added, "apps/site/a.ts"), /^apps\/site$/u);
		});

		it("refuses every change that is more than an added link", () => {
			const from = start();
			for (const drift of [
				{ ...added, "package.json": linked({ zod: "4.0.0" }) },
				{
					...added,
					"package.json": manifest("build", { devDependencies: {} }),
				},
				{ ...added, "package.json": linked({ "@hobo/absent": "workspace:*" }) },
			])
				assert.match(
					reasons(from, drift, CONTRACT),
					/workspace-wide input changed: package\.json/u,
				);
			const unnamed = start({ "apps/site/undeclared.ts": "export {};\n" });
			assert.equal(reasons(unnamed, added, CONTRACT), "");
			assert.match(
				reasons(
					unnamed,
					{ ...added, "pnpm-lock.yaml": lock([NAME], "4.0.1") },
					CONTRACT,
				),
				/pnpm-lock\.yaml changed/u,
			);
			assert.match(
				reasons(
					start({
						[`${YARD}/package.json`]: JSON.stringify({
							name: NAME,
							bin: "./cli.js",
						}),
					}),
					added,
					CONTRACT,
				),
				/workspace-wide input changed: package\.json/u,
			);
		});
	});
});
