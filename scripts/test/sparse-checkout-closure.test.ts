import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	formatFinding,
	scanLanes,
	scanRepository,
	scanWorkflow,
	sparseCovers,
} from "../checks/sparse-checkout-closure.mts";
import { readsLiveTree } from "../lib/live-tree.mts";
import {
	gitRepo,
	requiredClosure,
	type SparseRepo,
} from "../lib/required-closure.mts";

readsLiveTree("**/package.json", "**/*.{ts,mts,sh}");

const root = join(import.meta.dirname, "..", "..");
const fixture =
	"scripts/test/fixtures/sparse-checkout-closure/ci-health-missing-imports.yml";
const kernelImports = [
	"scripts/lib/input-schemas.mts",
	"packages/internal/core/kernel/src/_generated/cue/data_models/validate.ts",
	"packages/internal/core/kernel/src/collect-unique.ts",
	"packages/internal/core/kernel/src/cue.ts",
	"packages/internal/core/kernel/src/input.ts",
];

function memoryRepo(files: Readonly<Record<string, string>>): SparseRepo {
	return {
		files: new Set(Object.keys(files)),
		read: (path) => files[path],
	};
}

function edited(
	repo: SparseRepo,
	path: string,
	from: string | RegExp,
	to: string,
): SparseRepo {
	const source = repo.read(path) ?? "";
	const changed = source.replace(from, to);
	assert.notEqual(changed, source, `${path} no longer contains ${from}`);
	return {
		files: repo.files,
		read: (file) => (file === path ? changed : repo.read(file)),
	};
}

function workflowFindings(repo: SparseRepo, workflow: string): string[] {
	return scanWorkflow(repo, workflow, repo.read(workflow) ?? "").findings.map(
		formatFinding,
	);
}

describe("sparse-checkout closure", () => {
	it("finds every file each sparse job runs inside its checkout, in every workflow under .github/workflows", () => {
		const scan = scanRepository(root);
		assert.deepEqual(scan.findings.map(formatFinding), []);
		for (const job of [
			".github/workflows/ci-health.yml#ci-health",
			".github/workflows/ci-health.yml#merge-flow",
			"scripts/ci/lanes/release-oci-live.sh",
			".github/workflows/ci-health.yml#main-red",
			".github/workflows/hobo-ci.yml#required-checks",
			".github/workflows/hobo-ci.yml#validation-probe",
			".github/workflows/merge-queue-reaper.yml#recovery",
			".github/workflows/pr-supersession.yml#supersession",
			".github/workflows/cd-site.yml#candidate",
			".github/workflows/cd-site.yml#publish",
			".github/workflows/release-hobo.yml#release-main-train-gate",
			".github/workflows/release-hobo.yml#release-hobo-cli",
			".github/workflows/release-hobo.yml#release-toolchain-image",
			".github/workflows/release-hobo.yml#release-github",
		])
			assert.ok(scan.checked.includes(job), job);
	});

	it("reports the imports a sparse list leaves out, in cone and non-cone mode", () => {
		const repo = gitRepo(root);
		const scan = scanWorkflow(
			repo,
			fixture,
			readFileSync(join(root, fixture), "utf8"),
		);
		const missing = (job: string) =>
			scan.findings
				.filter((finding) => finding.job === job)
				.map((finding) => finding.missing);
		for (const path of [
			...kernelImports,
			"package.json",
			"scripts/ci/data-models/merge_flow.cue",
		])
			assert.ok(missing("merge-flow-without-imports").includes(path), path);
		assert.ok(!missing("merge-flow-without-imports").includes(".hobo/ci.json"));
		for (const path of kernelImports.slice(1))
			assert.ok(missing("gate-cone-without-kernel").includes(path), path);
		assert.deepEqual(missing("install-without-dynamic-imports"), [
			"scripts/release/ensure-nbgv-toolchain.mts",
		]);
		assert.deepEqual(missing("covered-merge-flow"), []);
		assert.equal(scan.checked.length, 4);
	});

	it("reports the import failures that stopped the December nightly releases", () => {
		const repo = gitRepo(root);
		const site = ".github/workflows/cd-site.yml";
		const release = ".github/workflows/release-hobo.yml";
		const publisher = "apps/site/ci/scheduled.mts";
		assert.deepEqual(
			workflowFindings(
				edited(
					repo,
					publisher,
					/^/u,
					'import { repoRoot } from "@hobo/repo-root";\n',
				),
				site,
			),
			[
				`${site} job publish: ${publisher} cannot load tools/repo-root/dist/index.js: no earlier step builds @hobo/repo-root`,
			],
		);
		assert.ok(
			workflowFindings(
				edited(
					repo,
					release,
					/( {2}release-main-train-gate:[\s\S]*?) {6}- uses: \$\/\.github\/actions\/deps-layer\n/u,
					"$1      - uses: $/.github/actions/pnpm-store\n",
				),
				release,
			).includes(
				`${release} job release-main-train-gate: scripts/lib/nbgv-release-version.mts cannot load zod: no earlier step installs the dependencies of hobo-design`,
			),
		);
		assert.ok(
			workflowFindings(
				edited(
					repo,
					release,
					/^ +packages\/internal\/core\/kernel\/src\n/mu,
					"",
				),
				release,
			).includes(
				`${release} job release-toolchain-image: sparse-checkout misses packages/internal/core/kernel/src/_generated/cue/data_models/validate.ts, needed by scripts/lib/input-schemas.mts`,
			),
		);
	});

	it("tracks what each step installs and builds before the scripts after it load", () => {
		const repo = memoryRepo({
			"pnpm-workspace.yaml": 'packages:\n  - "packages/*"\n',
			"package.json": JSON.stringify({
				name: "root",
				scripts: { ship: "node scripts/ship.mts" },
				devDependencies: { "@x/a": "*", yaml: "1" },
			}),
			"packages/a/package.json": JSON.stringify({
				name: "@x/a",
				exports: { ".": "./dist/index.js", "./source": "./src/source.ts" },
				dependencies: { "@x/b": "*" },
			}),
			"packages/a/src/source.ts": 'import { b } from "@x/b";',
			"packages/b/package.json": JSON.stringify({
				name: "@x/b",
				exports: "./dist/index.js",
			}),
			".mise/tasks/all.toml":
				'["ship"]\ndepends = ["prepare"]\nrun = "pnpm run ship"\n\n["prepare"]\nrun = ["turbo run build --filter=@x/b"]\n',
			"scripts/ship.mts": [
				'import { source } from "@x/a/source";',
				'const lazy = () => import("yaml");',
			].join("\n"),
			"scripts/undeclared.mts": 'import "left-pad";',
			"scripts/required.mts":
				'const detail = createRequire(import.meta.url)(\n\t"../packages/a/dist/detail.js",\n);',
		});
		const missing = (...runs: string[]) =>
			workflowFindings(
				{
					files: repo.files,
					read: (path) =>
						path === "job.yml"
							? JSON.stringify({
									jobs: {
										job: {
											steps: [
												{ uses: "actions/checkout@v1" },
												...runs.map((run) => ({ run })),
											],
										},
									},
								})
							: repo.read(path),
				},
				"job.yml",
			).map((finding) => finding.replace(/^.*cannot load /u, ""));
		const install = "pnpm install --frozen-lockfile";
		assert.deepEqual(missing(install, "mise run --skip-tools ship"), []);
		assert.deepEqual(missing(install, "pnpm run ship"), [
			"packages/b/dist/index.js: no earlier step builds @x/b",
		]);
		assert.deepEqual(missing("mise run ship"), [
			"@x/a: no earlier step installs the dependencies of root",
			"@x/b: no earlier step installs the dependencies of @x/a",
		]);
		assert.deepEqual(
			missing("pnpm --filter . --filter @x/b... install", "mise run ship"),
			["@x/b: no earlier step installs the dependencies of @x/a"],
		);
		assert.deepEqual(missing(install, "node scripts/undeclared.mts"), [
			"left-pad: no manifest declares it for root",
		]);
		assert.deepEqual(missing("node scripts/required.mts"), [
			"packages/a/dist/detail.js: no earlier step builds @x/a",
		]);
		assert.deepEqual(missing("node packages/a/dist/cli.js"), [
			"packages/a/dist/cli.js: no earlier step builds @x/a",
		]);
	});

	it("reports a lane script that loads a build no lane step makes", () => {
		const repo = gitRepo(root);
		assert.ok(
			scanLanes(repo).checked.includes("scripts/ci/lanes/release-oci-live.sh"),
		);
		const eager = edited(
			repo,
			"scripts/release/push-release-service-image.mts",
			"import type { ReleaseImage }",
			"import { publishReleaseGhcrImages, type ReleaseImage }",
		);
		assert.deepEqual(scanLanes(eager).findings.map(formatFinding), [
			"scripts/ci/lanes/release-oci-live.sh job release-oci-live: scripts/release/create-github-release.mts cannot load packages/internal/providers/cd/release/dist/index.js: no earlier step builds @hobo/cd-release",
		]);
	});

	it("starts a lane with installed packages only when it declares the install", () => {
		const lane = (install: boolean) =>
			scanLanes(
				memoryRepo({
					"package.json": JSON.stringify({
						name: "root",
						dependencies: { yaml: "1" },
					}),
					"scripts/ci/lanes/probe.json": JSON.stringify({ needs: { install } }),
					"scripts/ci/lanes/probe.sh": "node scripts/probe.mts",
					"scripts/probe.mts": 'import "yaml";',
				}),
			).findings.map(formatFinding);
		assert.deepEqual(lane(true), []);
		assert.deepEqual(lane(false), [
			"scripts/ci/lanes/probe.sh job probe: scripts/probe.mts cannot load yaml: no earlier step installs the dependencies of root",
		]);
	});

	it("follows runtime imports and file-relative reads, not type-only imports or guarded shell paths", () => {
		const repo = memoryRepo({
			"scripts/entry.mts": [
				'import type { Shape } from "./shape.ts";',
				'import { value } from "../lib/value.mts";',
				'export { other } from "./other.mts";',
				'const lazy = () => import("./lazy.mts");',
				'const pins = join(import.meta.dirname, "data", "pins.json");',
				'const config = readFileSync(".hobo/ci.json", "utf8");',
			].join("\n"),
			"scripts/shape.ts": "export type Shape = string;",
			"lib/value.mts": 'const nested = readFileSync(".hobo/nested.json");',
			"scripts/other.mts": "export const other = 1;",
			"scripts/lazy.mts": "export {};",
			"scripts/data/pins.json": "{}",
			".hobo/ci.json": "{}",
			".hobo/nested.json": "{}",
			"tool.sh": [
				"# scripts/commented.mts",
				'echo "from optional.toml"',
				"version_file=pinned.txt",
				'if [ -f optional.toml ] && [ -f "${version_file}" ]; then cat pinned.txt; fi',
				"node scripts/entry.mts",
			].join("\n"),
			"scripts/commented.mts": "",
			"optional.toml": "",
			"pinned.txt": "",
		});
		assert.deepEqual([...requiredClosure(repo, ["tool.sh"]).keys()].sort(), [
			".hobo/ci.json",
			"lib/value.mts",
			"scripts/data/pins.json",
			"scripts/entry.mts",
			"scripts/lazy.mts",
			"scripts/other.mts",
			"tool.sh",
		]);
	});

	it("reads sparse patterns the way git does in each mode", () => {
		const cone = { cone: true, patterns: ["scripts/ci"] };
		assert.ok(sparseCovers(cone, "package.json"));
		assert.ok(sparseCovers(cone, "scripts/ci/deep/file.mts"));
		assert.ok(sparseCovers(cone, "scripts/top.mts"));
		assert.ok(!sparseCovers(cone, "scripts/lib/file.mts"));
		const listed = {
			cone: false,
			patterns: [
				"scripts/ci/a.mts",
				"pnpm-lock.yaml",
				"packages/kernel/src/",
				"/*",
				"!/docs/",
			],
		};
		assert.ok(sparseCovers(listed, "scripts/ci/a.mts"));
		assert.ok(sparseCovers(listed, "apps/x/pnpm-lock.yaml"));
		assert.ok(sparseCovers(listed, "packages/kernel/src/deep/x.ts"));
		assert.ok(!sparseCovers(listed, "docs/index.md"));
		const narrow = {
			cone: false,
			patterns: ["scripts/ci/a.mts", "packages/kernel/src/"],
		};
		assert.ok(!sparseCovers(narrow, "scripts/ci/b.mts"));
		assert.ok(!sparseCovers(narrow, "packages/kernel/src"));
	});
});
