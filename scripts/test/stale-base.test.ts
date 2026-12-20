import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	deltaOf,
	describeGroupStaleness,
	describeStaleness,
	groupStaleness,
	staleness,
	staleReasons,
	testedBaseAt,
} from "../ci/stale-base.mts";
import { type Gh, landStacks, type Pull } from "../dev/land-stacks.mts";

const PACKAGES = new Set([
	"packages/internal/ci/core/package.json",
	"packages/internal/providers/secrets/bitwarden/package.json",
	"apps/cli/package.json",
]);
const exists = (path: string) => PACKAGES.has(path);
const delta = (...paths: string[]) => deltaOf(paths, exists);

describe("stale base", () => {
	it("lets a pull request queue when main changed only packages it does not change", () => {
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

	it("refuses when main changed a package the pull request also changes", () => {
		assert.deepEqual(
			staleReasons(
				delta("packages/internal/ci/core/test/support/fixture.ts"),
				delta("packages/internal/ci/core/test/fleet-store-conformance.test.ts"),
			),
			["main changed packages/internal/ci/core, which it also changes"],
		);
	});

	it("refuses when either side changed a workspace-wide input", () => {
		assert.match(
			staleReasons(
				delta("tsconfig.base.json"),
				delta("apps/cli/src/index.ts"),
			).join("\n"),
			/main changed a workspace-wide input/u,
		);
		assert.match(
			staleReasons(
				delta("apps/cli/src/index.ts"),
				delta("tsconfig.base.json"),
			).join("\n"),
			/the pull request changes a workspace-wide input/u,
		);
	});

	it("refuses linted code queued after main changed a lint rule", () => {
		assert.deepEqual(
			staleReasons(
				delta("tools/oxlint/anti-slop-hobo/rules/no-tagged-digest-image.ts"),
				delta(
					"packages/internal/providers/secrets/bitwarden/test/support/pact-world.ts",
				),
			),
			["main changed the lint rules or their configuration"],
		);
		assert.deepEqual(
			staleReasons(delta("oxlint.config.ts"), delta("docs/ci/lanes.md")),
			[],
		);
	});

	it("refuses a lint rule change queued after main changed linted files", () => {
		assert.deepEqual(
			staleReasons(
				delta("apps/cli/src/index.ts"),
				delta("tools/oxlint/anti-slop-hobo/rules/no-tagged-digest-image.ts"),
			),
			[
				"the pull request changes the lint rules or their configuration and main changed linted files",
			],
		);
		assert.deepEqual(
			staleReasons(delta("docs/ci/lanes.md"), delta("biome.json")),
			[],
		);
	});

	it("refuses a whole-tree guard test change checked before main changed any file", () => {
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
			"the pull request changes test/fixture-paths-at-root.test.ts, which scans every tracked file, and main changed files since its checks ran",
		]);
		assert.deepEqual(staleReasons(editedAllowances, removedLiteral), [
			"main changed test/fixture-paths-at-root.test.ts, which scans every tracked file",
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

	it("reads both diffs from git and names the tested base", () => {
		const answers = new Map([
			["merge-base main head", "fork\n"],
			["diff --name-only tested main", "packages/internal/ci/core/src/a.ts\n"],
			["diff --name-only fork head", "packages/internal/ci/core/src/b.ts\n"],
			[
				"rev-list -1 --first-parent --before=2026-12-20T03:00:00Z main",
				"tested\n",
			],
		]);
		const git = (...args: string[]) => answers.get(args.join(" ")) ?? "";
		assert.equal(testedBaseAt(git, "main", "2026-12-20T03:00:00Z"), "tested");
		const found = staleness(git, "tested", "main", "head", exists);
		assert.deepEqual(describeStaleness(7, "topic", found), [
			"#7: refused: its checks ran on main at tested, and main is now main; merge origin/main into topic and let its checks pass again",
			"  main changed packages/internal/ci/core, which it also changes",
		]);
		assert.deepEqual(
			describeStaleness(7, "topic", { ...found, reasons: [] }),
			[],
		);
		assert.equal(
			testedBaseAt(() => "", "main", "2026-12-20T03:00:00Z"),
			undefined,
		);
	});

	it("keeps stack:land from queueing a stale pull request and queues a fresh one", () => {
		const pull: Pull = {
			number: 9,
			title: "fix",
			branch: "topic",
			base: "main",
			head: "a".repeat(40),
			draft: false,
		};
		const queued: number[] = [];
		const gh = (reasons: string[]): Gh => ({
			pulls: () => [pull],
			mergeMethod: () => "squash",
			branchTip: () => pull.head,
			staleBase: () => reasons,
			landStack(top) {
				queued.push(top.number);
				return { status: "enqueued", message: "queued" };
			},
			settle: () => ({ status: "merged", message: "merged" }),
		});
		const stale = landStacks(gh(["#9: refused: stale"]), { apply: true });
		assert.deepEqual(queued, []);
		assert.match(stale.report.join("\n"), /#9: refused: stale/u);
		landStacks(gh([]), { apply: true });
		assert.deepEqual(queued, [9]);
	});
});

describe("stale base in a merge group", () => {
	const answers = new Map([
		["diff --name-only tested group", "packages/internal/ci/core/src/a.ts\n"],
		["diff --name-only group HEAD", "packages/internal/ci/core/src/b.ts\n"],
		["diff --name-only fresh group", "apps/cli/src/index.ts\n"],
	]);
	const git = (...args: string[]) => answers.get(args.join(" ")) ?? "";

	it("fails a group whose pull request was checked before main changed its package", () => {
		assert.deepEqual(
			describeGroupStaleness(
				"b".repeat(40),
				groupStaleness(git, "tested", "group", "HEAD", exists),
			),
			[
				"stale base: bbbbbbbbbb was checked on main at tested, and this group is based on group; merge origin/main and re-run",
				"  main changed packages/internal/ci/core, which it also changes",
			],
		);
	});

	it("passes a group when main changed only other packages", () => {
		assert.deepEqual(
			describeGroupStaleness(
				"b".repeat(40),
				groupStaleness(git, "fresh", "group", "HEAD", exists),
			),
			[],
		);
	});

	it("fails a group whose pull request has no passing run", () => {
		assert.match(
			describeGroupStaleness("b".repeat(40), undefined).join("\n"),
			/no passing HoBo CI Fabric pull request run on bbbbbbbbbb; merge origin\/main and re-run/u,
		);
	});
});
