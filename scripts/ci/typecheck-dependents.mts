import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	buildWorkspace,
	readWorkspace,
	type WorkspacePackage,
} from "../dev/build-workspace.mts";
import { uniqueEntries } from "../lib/input-schemas.mts";
import {
	buildImportGraph,
	dependents as importingFiles,
} from "../lib/lint-graph.mts";
import { packageOwnerLookup } from "../lib/relative-imports.mts";
import {
	type AffectedLanes,
	affectedLanes,
	diffRootFileReader,
	lockedChangeOf,
	type ReadRootFile,
} from "./affected-lanes.mts";
import { changedFiles, matchesAny, NOT_NEEDED } from "./ci-lanes.mts";
import { withDependencyScope } from "./locked-dependencies.mts";
import { reachDependents } from "./merge-group-classifier.mts";
import { NO_TASK_CACHE, resolveTurboInvoke } from "./turbo-invoke.mts";

type Package = Pick<WorkspacePackage, "name" | "dir" | "dependencies">;

type PackageChange = Readonly<{
	paths: readonly string[];
	buildExclusions: readonly string[];
	exports: readonly string[];
}>;

export function changesDependents({
	paths,
	buildExclusions,
	exports,
}: PackageChange): boolean {
	return (
		paths.length === 0 ||
		paths.some((path) => !matchesAny(path, buildExclusions)) ||
		exports.some((path) => matchesAny(path, buildExclusions))
	);
}

export function typecheckClosure(
	packages: readonly Package[],
	changed: ReadonlyMap<string, boolean>,
): readonly string[] {
	const dependents = new Map<string, string[]>();
	for (const { name, dependencies } of packages)
		for (const dependency of dependencies)
			dependents.set(dependency, [...(dependents.get(dependency) ?? []), name]);
	const propagating = packages.flatMap(({ name, dir }) =>
		changed.get(dir) === true ? [name] : [],
	);
	const reached = reachDependents(
		propagating,
		(name) => dependents.get(name) ?? [],
	);
	return packages
		.filter(({ name, dir }) => reached.has(name) || changed.has(dir))
		.map(({ name }) => name)
		.sort();
}

type TurboTasks = Readonly<
	Record<string, { dependsOn?: readonly string[]; inputs?: readonly string[] }>
>;

function turboTasks(root: string, dir: string): TurboTasks {
	const file = join(root, dir, "turbo.json");
	return existsSync(file)
		? (JSON.parse(readFileSync(file, "utf8")).tasks ?? {})
		: {};
}

function taskOf(root: string, pkg: Package, task: string) {
	const workspace = turboTasks(root, ".");
	return {
		...workspace[task],
		...workspace[`${pkg.name}#${task}`],
		...turboTasks(root, pkg.dir)[task],
	};
}

export function typecheckBuilds(
	packages: readonly Package[],
	selected: readonly string[],
	root: string = process.cwd(),
): readonly string[] {
	const names = new Set(packages.map(({ name }) => name));
	const chosen = new Set(selected);
	const builds = new Set<string>();
	for (const pkg of packages) {
		if (!chosen.has(pkg.name)) continue;
		for (const task of taskOf(root, pkg, "typecheck").dependsOn ?? []) {
			const owner = /^(.+)#build$/u.exec(task)?.[1];
			if (task === "^build")
				for (const name of pkg.dependencies) builds.add(name);
			else if (task === "build") builds.add(pkg.name);
			else if (owner !== undefined && names.has(owner)) builds.add(owner);
			else
				throw new Error(
					`${pkg.name}#typecheck depends on ${task}, which is not a workspace build`,
				);
		}
	}
	return [...builds].sort();
}

function exportedPaths(manifest: string): readonly string[] {
	const exports = JSON.stringify(JSON.parse(manifest).exports ?? {});
	return [...exports.matchAll(/"\.\/([^"]+)"/gu)].flatMap(([, path]) =>
		path === undefined ? [] : [path],
	);
}

const DEPENDENCY_FILES = new Set(["pnpm-lock.yaml", "pnpm-workspace.yaml"]);
const UNREADABLE_BY_TYPES = /\.md$/u;
const TYPE_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx|json)$/u;

function changedLanes(
	changed: readonly string[],
	read: ReadRootFile,
): AffectedLanes {
	const vendored = changed.find((path) => path.startsWith("external/"));
	if (vendored !== undefined)
		return { mode: "all", reason: `linked source changed: ${vendored}` };
	if (
		changed.some((path) => DEPENDENCY_FILES.has(path)) &&
		lockedChangeOf(changed, read) === undefined
	)
		return { mode: "all", reason: "the dependency change has no scope" };
	return affectedLanes(changed, existsSync, undefined, read);
}

function packageFilesReading(
	root: string,
	changed: readonly string[],
): readonly string[] {
	if (changed.length === 0) return [];
	const tracked = execFileSync("git", ["ls-files", "-z"], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	})
		.split("\0")
		.filter((path) => path !== "" && existsSync(join(root, path)));
	const graph = buildImportGraph(
		root,
		new Map(tracked.map((path) => [path, path])),
		undefined,
	);
	return [...importingFiles(graph, changed)];
}

export function selectTypechecks(
	base: string,
	root: string = process.cwd(),
	packages: readonly Package[] = readWorkspace(root),
): readonly string[] {
	const everything = packages.map(({ name }) => name).sort();
	const diff = changedFiles(base);
	if (diff === null) {
		console.error("typecheck-dependents: every package (base unresolved)");
		return everything;
	}
	const changed = diff.filter((path) => !UNREADABLE_BY_TYPES.test(path));
	if (changed.length === 0) return [];
	const lanes = changedLanes(
		changed,
		withDependencyScope(diffRootFileReader(base)),
	);
	if (lanes.mode === "all") {
		console.error(`typecheck-dependents: every package (${lanes.reason})`);
		return everything;
	}
	const byDir = uniqueEntries(
		packages,
		({ dir }) => dir,
		(first, second) => first.name === second.name,
	);
	const ownerOf = packageOwnerLookup(byDir);
	const shared = changed.filter(
		(path) => TYPE_SOURCE.test(path) && ownerOf(path) === undefined,
	);
	const pathsByDir = new Map<string, string[]>();
	if (lanes.mode === "filtered")
		for (const filter of lanes.filters)
			pathsByDir.set(filter.replace(/^--filter=\.\//u, ""), []);
	for (const path of [...changed, ...packageFilesReading(root, shared)]) {
		const dir = ownerOf(path)?.dir;
		if (dir === undefined) continue;
		const paths = pathsByDir.get(dir) ?? [];
		paths.push(path.slice(dir.length + 1));
		pathsByDir.set(dir, paths);
	}
	const spreads = new Map<string, boolean>();
	for (const [dir, paths] of pathsByDir) {
		const pkg = byDir.get(dir);
		if (pkg === undefined) throw new Error(`${dir} is not in the workspace`);
		const manifest = readFileSync(join(root, dir, "package.json"), "utf8");
		spreads.set(
			dir,
			changesDependents({
				paths,
				buildExclusions: (taskOf(root, pkg, "build").inputs ?? []).flatMap(
					(glob) => (glob.startsWith("!") ? [glob.slice(1)] : []),
				),
				exports: exportedPaths(manifest),
			}),
		);
	}
	return typecheckClosure(packages, spreads);
}

async function typecheck(selected: readonly string[]): Promise<number> {
	const builds = typecheckBuilds(readWorkspace(), selected);
	const started = performance.now();
	if (builds.length > 0)
		await buildWorkspace({
			packages: builds,
			builders: availableParallelism(),
			verifyGenerated: true,
		});
	const built = performance.now();
	const { command, prefix } = resolveTurboInvoke();
	const { status } = spawnSync(
		command,
		[
			...prefix,
			"run",
			"typecheck",
			...selected.map((name) => `--filter=${name}`),
			`--cache=${NO_TASK_CACHE}`,
			"--continue=always",
			"--output-logs=errors-only",
			"--concurrency=100%",
			"--only",
		],
		{ stdio: "inherit" },
	);
	console.log(
		`typecheck-dependents: ${selected.length} package(s), build ${((built - started) / 1000).toFixed(1)}s, typecheck ${((performance.now() - built) / 1000).toFixed(1)}s`,
	);
	return status ?? 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const [mode, base = ""] = process.argv.slice(2);
	if (mode !== "scope" && mode !== "run")
		throw new Error("usage: typecheck-dependents.mts scope|run <base>");
	const selected = selectTypechecks(base);
	if (selected.length === 0) {
		console.log("No package type-check reads this change");
		process.exitCode = NOT_NEEDED;
	} else if (mode === "scope")
		console.log(`${selected.length} package type-check(s) read this change`);
	else process.exitCode = await typecheck(selected);
}
