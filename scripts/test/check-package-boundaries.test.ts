import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readsLiveTree } from "../lib/live-tree.mts";
import { ROOT_FILES_ON_PRIVATE_SOURCE } from "../lib/package-boundaries-scan.mts";

readsLiveTree("**/package.json", "**/*.{ts,tsx,mts,mjs,js}");

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

interface Report {
	readonly edges: ReadonlyArray<{
		readonly from_path: string;
		readonly to_path: string;
	}>;
	readonly violations: ReadonlyArray<{
		readonly rule: string;
		readonly from_path: string;
		readonly to_path: string;
		readonly file?: string;
		readonly specifier?: string;
	}>;
}

type BoundaryRun = {
	readonly status: number | null;
	readonly report: Report;
};

let boundaryRun: BoundaryRun | undefined;

function run(): BoundaryRun {
	boundaryRun ??= scan();
	return boundaryRun;
}

function scan(): BoundaryRun {
	const result = spawnSync(
		process.execPath,
		[
			"--import",
			join(root, "scripts/lib/ts-loader.mts"),
			"--input-type=module",
			"--eval",
			`import { registerHooks } from "node:module";
			registerHooks({
				load(url, context, next) {
					if (url.includes("/packages/internal/core/kernel/dist/"))
						throw new Error("Boundary checks must run before kernel compilation");
					return next(url, context);
				}
			});
			await import("./scripts/checks/package-boundaries.mts");`,
		],
		{ cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
	);
	const line = result.stdout
		.split("\n")
		.find((entry) => entry.trim().startsWith("{"));
	assert.ok(line, `no JSON report in output: ${result.stdout}${result.stderr}`);
	return { status: result.status, report: JSON.parse(line) as Report };
}

describe("check-package-boundaries", () => {
	it("includes provider SDKs in the graph", () => {
		assert.ok(
			run().report.edges.some(
				(edge) =>
					edge.from_path === "packages/internal/providers/iac/pulumi" &&
					edge.to_path === "@pulumi/pulumi",
			),
		);
	});

	it("does not read an import quoted inside a string literal as a dependency", () => {
		const { status, report } = run();
		const has = (from: string, to: string): boolean =>
			report.edges.some(
				(edge) => edge.from_path === from && edge.to_path === to,
			);

		assert.ok(
			has(
				"packages/internal/providers/secrets/openbao",
				"packages/internal/identity/core",
			),
			"the real adapter-openbao -> identity edge went missing",
		);
		assert.ok(
			!has(
				"packages/internal/identity/core",
				"packages/internal/providers/secrets/openbao",
			),
			"a quoted import in a remediation message was counted as a dependency",
		);
		assert.deepEqual(report.violations, []);
		assert.equal(status, 0);
	});

	it("still finds ordinary imports, so the fix did not blind the scan", () => {
		const { report } = run();
		for (const [from, to] of [
			["packages/internal/core/yards", "packages/internal/core/kernel"],
			["packages/internal/core/camps", "packages/internal/core/bindles"],
			[
				"packages/internal/providers/cloud/defaults",
				"packages/internal/providers/cloud/azure",
			],
		] as const) {
			assert.ok(
				report.edges.some(
					(edge) => edge.from_path === from && edge.to_path === to,
				),
				`expected edge ${from} -> ${to}`,
			);
		}
		assert.ok(report.edges.length > 200, "the edge graph collapsed");
	});
});

describe("dev-only contract-harness edge", () => {
	it("is discovered, and exempted rather than absent", () => {
		const { status, report } = run();

		assert.ok(
			report.edges.some(
				(edge) =>
					edge.from_path === "packages/internal/providers/packs/framework" &&
					edge.to_path === "packages/internal/testing/contract-harness",
			),
			"pack-framework -> contract-harness is missing from the graph, so a clean run proves nothing about the dev exemption",
		);
		assert.deepEqual(report.violations, []);
		assert.equal(status, 0);
	});

	it("reports one edge per package pair, so a dev sighting cannot be counted twice", () => {
		const { report } = run();
		const seen = new Set<string>();
		const duplicates: string[] = [];
		for (const edge of report.edges) {
			const key = `${edge.from_path}->${edge.to_path}`;
			if (seen.has(key)) duplicates.push(key);
			seen.add(key);
		}
		assert.deepEqual(
			duplicates,
			[],
			"mergeWorkspaceEdges must collapse the declared and source sightings of a pair into one edge; two rows means the dev marker is decided by whichever row a rule happens to read",
		);
	});
});

describe("relative cross-package imports", () => {
	let fixture = "";
	const files = {
		"package.json": '{ "name": "fixture-root", "private": true }',
		"pnpm-workspace.yaml": "packages:\n  - apps/*\n",
		"apps/alpha/package.json": '{ "name": "@hobo/alpha" }',
		"apps/beta/package.json": '{ "name": "@hobo/beta" }',
		"apps/alpha/src/own.ts": "export const own = 1;\n",
		"apps/alpha/src/index.ts":
			'export { helper } from "../../beta/src/helper.ts";\nexport { own } from "./own.ts";\n',
		"apps/alpha/test/alpha.test.ts":
			'import "@hobo/beta";\nimport { own } from "../src/own.ts";\nexport type Tool = import("../../../scripts/tool.ts").Tool;\nexport const load = () => import("../../beta/src/helper.ts");\n',
		"apps/alpha/dist/index.js": 'export * from "../../beta/src/helper.ts";\n',
		"apps/beta/src/helper.ts": "export const helper = 2;\n",
		"scripts/tool.ts": "export type Tool = string;\n",
		"test/root.test.ts":
			'import { helper } from "../apps/beta/src/helper.ts";\n',
		"scripts/checks/verdict.mts":
			'import type { Verdict } from "../../apps/beta/data-models/verdict.cue";\n',
		"scripts/ci/beta-vitest-shard.config.ts":
			'import beta from "../../apps/beta/vitest.config.ts";\n',
	};

	before(() => {
		fixture = mkdtempSync(join(tmpdir(), "package-boundaries-"));
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(fixture, path)), { recursive: true });
			writeFileSync(join(fixture, path), text);
		}
		spawnSync("git", ["init", "-q"], { cwd: fixture });
		spawnSync("git", ["add", "."], { cwd: fixture });
		writeFileSync(
			join(fixture, "apps/beta/src/untracked.ts"),
			'export { own } from "../../alpha/src/own.ts";\n',
		);
	});

	after(() => rmSync(fixture, { recursive: true, force: true }));

	it("reports each tracked import whose relative path enters another workspace package", () => {
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				join(root, "scripts/lib/ts-loader.mts"),
				join(root, "scripts/checks/package-boundaries.mts"),
				`--root=${fixture}`,
			],
			{ cwd: root, encoding: "utf8" },
		);
		const line = result.stdout
			.split("\n")
			.find((entry) => entry.trim().startsWith("{"));
		assert.ok(line, `no JSON report: ${result.stdout}${result.stderr}`);
		const report = JSON.parse(line) as Report;
		assert.deepEqual(
			report.violations
				.filter(
					(violation) => violation.rule === "relative-cross-package-import",
				)
				.map(({ file, specifier, from_path, to_path }) => ({
					file,
					specifier,
					from_path,
					to_path,
				})),
			[
				{
					file: "apps/alpha/src/index.ts",
					specifier: "../../beta/src/helper.ts",
					from_path: "apps/alpha",
					to_path: "apps/beta",
				},
				{
					file: "apps/alpha/test/alpha.test.ts",
					specifier: "../../beta/src/helper.ts",
					from_path: "apps/alpha",
					to_path: "apps/beta",
				},
				{
					file: "test/root.test.ts",
					specifier: "../apps/beta/src/helper.ts",
					from_path: ".",
					to_path: "apps/beta",
				},
			],
		);
		assert.equal(result.status, 1);
	});

	it("exempts only root files that still import package source", () => {
		for (const file of ROOT_FILES_ON_PRIVATE_SOURCE)
			assert.match(
				readFileSync(join(root, file), "utf8"),
				/from "\.\.\/\.\.\/packages\//u,
				file,
			);
	});
});
