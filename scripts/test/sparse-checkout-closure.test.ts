import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	formatFinding,
	gitRepo,
	requiredClosure,
	type SparseRepo,
	scanRepository,
	scanWorkflow,
	sparseCovers,
} from "../checks/sparse-checkout-closure.mts";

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

describe("sparse-checkout closure", () => {
	it("finds every file each sparse job runs inside its checkout, in every workflow under .github/workflows", () => {
		const scan = scanRepository(root);
		assert.deepEqual(scan.findings.map(formatFinding), []);
		for (const job of [
			".github/workflows/ci-health.yml#ci-health",
			".github/workflows/ci-health.yml#merge-flow",
			".github/workflows/ci-health.yml#main-red",
			".github/workflows/hobo-ci.yml#required-checks",
			".github/workflows/hobo-ci.yml#validation-probe",
			".github/workflows/merge-queue-reaper.yml#recovery",
			".github/workflows/pr-supersession.yml#supersession",
			".github/workflows/runner-cache-prewarm.yml#pnpm-store",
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
		assert.deepEqual(missing("prewarm-without-dynamic-imports"), [
			"scripts/release/ensure-nbgv-toolchain.mts",
		]);
		assert.deepEqual(missing("covered-merge-flow"), []);
		assert.equal(scan.checked.length, 4);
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
