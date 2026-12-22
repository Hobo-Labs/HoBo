import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import {
	databaseDriverOf,
	detectWorkspaceCycles,
	mergeWorkspaceEdges,
	parseWorkspaceEdge,
	providerSdkOf,
	validateBoundaryImports,
	type WorkspaceEdge,
} from "#hobo/testing-conformance/boundaries";
import { defaultLintCacheDir } from "./lint-cache.mts";
import {
	type ModuleFactsCache,
	moduleFactsCache,
} from "./module-facts-cache.mts";
import type { BoundaryVerdict } from "./package-boundaries-verdict.mts";
import {
	packageOwnerLookup,
	relativeImportTarget,
} from "./relative-imports.mts";
import { readModule } from "./test-import-specifiers.mts";
import { listPackageDirs } from "./workspace-packages.mts";

const BOUNDARY_ROOTS: ReadonlySet<string> = new Set([
	"packages",
	"apps",
	"tools",
]);

function listPackageJsonFiles(root: string): string[] {
	return listPackageDirs(root)
		.filter((dir) => BOUNDARY_ROOTS.has(dir.split("/")[0] ?? ""))
		.map((dir) => join(root, dir, "package.json"))
		.sort();
}

function packagePathFromJson(root: string, packageJsonPath: string): string {
	return relative(root, dirname(packageJsonPath)).replaceAll("\\", "/");
}

function packageNameOf(specifier: string): string {
	const parts = specifier.split("/");
	return (
		specifier.startsWith("@") ? parts.slice(0, 2) : parts.slice(0, 1)
	).join("/");
}

function edgeTarget(
	specifier: string,
	packageMap: Map<string, string>,
): string | undefined {
	return (
		packageMap.get(packageNameOf(specifier)) ??
		databaseDriverOf(specifier) ??
		providerSdkOf(specifier)
	);
}

function collectDeclaredEdges(
	root: string,
	packageJsonPath: string,
	packageMap: Map<string, string>,
): WorkspaceEdge[] {
	const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
		optionalDependencies?: Record<string, string>;
		peerDependencies?: Record<string, string>;
	};

	const from = packagePathFromJson(root, packageJsonPath);
	const edges: WorkspaceEdge[] = [];
	const runtimeNames = new Set([
		...Object.keys(pkg.dependencies ?? {}),
		...Object.keys(pkg.optionalDependencies ?? {}),
		...Object.keys(pkg.peerDependencies ?? {}),
	]);
	const depSections: readonly [Record<string, string> | undefined, boolean][] =
		[
			[pkg.dependencies, false],
			[pkg.optionalDependencies, false],
			[pkg.peerDependencies, false],
			[pkg.devDependencies, true],
		];

	for (const [section, isDevSection] of depSections) {
		if (!section) {
			continue;
		}

		for (const [name] of Object.entries(section)) {
			const to = edgeTarget(name, packageMap);
			if (!to) {
				continue;
			}

			const dev = isDevSection && !runtimeNames.has(name);
			edges.push(parseWorkspaceEdge(dev ? { from, to, dev } : { from, to }));
		}
	}

	return edges;
}

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;

function collectSourceEdges(
	root: string,
	packageDir: string,
	packageMap: Map<string, string>,
	facts: ModuleFactsCache,
): WorkspaceEdge[] {
	const srcDir = join(packageDir, "src");
	const edges: WorkspaceEdge[] = [];
	const from = relative(root, packageDir).replaceAll("\\", "/");

	function walk(dir: string): void {
		for (const name of readdirSync(dir)) {
			const fullPath = join(dir, name);
			const stats = statSync(fullPath, { throwIfNoEntry: false });

			if (stats === undefined) {
				continue;
			}

			if (stats.isDirectory()) {
				walk(fullPath);
				continue;
			}

			if (!SOURCE_FILE.test(name)) {
				continue;
			}

			const source = readFileSync(fullPath, "utf8");
			const file = relative(root, fullPath).replaceAll("\\", "/");
			const { imports } = facts.read(file, source, () =>
				readModule(source, file),
			);

			for (const { specifier } of imports) {
				const to = edgeTarget(specifier, packageMap);
				if (!to || to === from) {
					continue;
				}

				edges.push(parseWorkspaceEdge({ from, to }));
			}
		}
	}

	if (statSync(srcDir, { throwIfNoEntry: false })?.isDirectory() === true) {
		walk(srcDir);
	}

	return edges;
}

const RELATIVE_SPECIFIER = /["'`]\.\.?\//u;
const UNSCANNED_PATH = /^external\/|(?:^|\/)(?:node_modules|dist)\//u;
const RELATIVE_CROSS_PACKAGE_IMPORT = "relative-cross-package-import";
const ROOT_IMPORTER = ".";
const ROOT_SOURCE = /^(?:scripts|test|model)\//u;
const VITEST_SHARD_CONFIG = /^scripts\/ci\/[\w-]+-vitest-shard\.config\.ts$/u;
const SCHEMA_SOURCE = /\/data-models\/[^/]+\.(?:cue|proto)$/u;
export const ROOT_FILES_ON_PRIVATE_SOURCE: ReadonlySet<string> = new Set([
	"scripts/dev/benchmark-protobuf.mts",
	"scripts/test/ci-deps-image-mount.test.ts",
]);

type BoundaryViolation = BoundaryVerdict["violations"][number];

function trackedFiles(root: string): string[] {
	const listed = spawnSync("git", ["ls-files", "-z", "--cached"], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	});
	if (listed.status !== 0)
		throw new Error(`package-boundaries: git ls-files failed in ${root}`);
	return listed.stdout.split("\0").filter((path) => path !== "");
}

function readTracked(root: string, file: string): string | undefined {
	try {
		return readFileSync(join(root, file), "utf8");
	} catch {
		return undefined;
	}
}

function rootImporter(file: string): string | undefined {
	return ROOT_SOURCE.test(file) &&
		!VITEST_SHARD_CONFIG.test(file) &&
		!ROOT_FILES_ON_PRIVATE_SOURCE.has(file)
		? ROOT_IMPORTER
		: undefined;
}

function collectRelativeImportViolations(
	root: string,
	facts: ModuleFactsCache,
): BoundaryViolation[] {
	const packageDirs = listPackageDirs(root).filter(
		(dir) => !UNSCANNED_PATH.test(`${dir}/`),
	);
	const ownerOf = packageOwnerLookup(
		new Map(packageDirs.map((dir) => [dir, dir])),
	);
	const violations: BoundaryViolation[] = [];
	for (const file of trackedFiles(root)) {
		if (!SOURCE_FILE.test(file) || UNSCANNED_PATH.test(file)) continue;
		const importer = ownerOf(file) ?? rootImporter(file);
		if (importer === undefined) continue;
		const source = readTracked(root, file);
		if (source === undefined || !RELATIVE_SPECIFIER.test(source)) continue;
		const { imports } = facts.read(file, source, () =>
			readModule(source, file),
		);
		for (const { specifier } of imports) {
			const target = relativeImportTarget(file, specifier);
			if (!target?.insideRepository) continue;
			const owner = ownerOf(target.path);
			if (owner === undefined || owner === importer) continue;
			if (importer === ROOT_IMPORTER && SCHEMA_SOURCE.test(target.path))
				continue;
			violations.push({
				rule: RELATIVE_CROSS_PACKAGE_IMPORT,
				from_path: importer,
				to_path: owner,
				file,
				specifier,
				effect: "deny",
			});
		}
	}
	return violations;
}

function relativeImportError(violation: BoundaryViolation): string {
	const name =
		violation.from_path === ROOT_IMPORTER
			? "its package name or a #hobo entry"
			: "its package name";
	return `import ${violation.to_path} by ${name}, not a relative path: ${violation.file} imports "${violation.specifier}"`;
}

export function validateBoundaries(root: string): BoundaryVerdict {
	const facts = moduleFactsCache(root, defaultLintCacheDir(root));
	const packageJsonFiles = listPackageJsonFiles(root);
	const packageMap = new Map<string, string>();

	for (const packageJsonPath of packageJsonFiles) {
		const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
			name?: string;
		};
		if (pkg.name?.startsWith("@hobo/")) {
			packageMap.set(pkg.name, packagePathFromJson(root, packageJsonPath));
		}
	}

	const discovered: WorkspaceEdge[] = [];

	for (const packageJsonPath of packageJsonFiles) {
		const packageDir = dirname(packageJsonPath);

		discovered.push(
			...collectDeclaredEdges(root, packageJsonPath, packageMap),
			...collectSourceEdges(root, packageDir, packageMap, facts),
		);
	}
	const relativeImports = collectRelativeImportViolations(root, facts);
	facts.save();

	const edges = mergeWorkspaceEdges(discovered);
	const boundary = validateBoundaryImports(edges);
	const cycles = detectWorkspaceCycles(edges);
	return {
		edges: edges.map((edge) => ({ from_path: edge.from, to_path: edge.to })),
		violations: [
			...boundary.violations,
			...cycles.violations,
			...relativeImports,
		],
		errors: [
			...boundary.errors,
			...cycles.errors,
			...relativeImports.map(relativeImportError),
		],
	};
}
