import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { listPackageDirs, REPO_ROOT } from "../lib/workspace-packages.mts";

export const BUILD_ROOTS = ["packages/", "apps/", "tools/"] as const;
export const CACHE_DIR = join("node_modules", ".cache", "hobo-build");

const COMPILE = /^(?:tsc|tsgo|tsrs) -p (\S+)$/u;

export type BuildSteps = Readonly<{
	pre: readonly string[];
	configs: readonly string[];
	post: readonly string[];
}>;

export function parseBuildScript(script: string): BuildSteps {
	const segments = script
		.split("&&")
		.map((segment) => segment.trim())
		.filter((segment) => segment !== "");
	const first = segments.findIndex((segment) => COMPILE.test(segment));
	if (first === -1) return { pre: [], configs: [], post: segments };
	let end = first;
	while (end < segments.length && COMPILE.test(segments[end] ?? "")) end++;
	return {
		pre: segments.slice(0, first),
		configs: segments
			.slice(first, end)
			.map((segment) => COMPILE.exec(segment)?.[1] ?? ""),
		post: segments.slice(end),
	};
}

export function withLifecycle(
	steps: BuildSteps,
	scripts: Readonly<Record<string, string>>,
): BuildSteps {
	return {
		pre: [
			...(scripts.prebuild === undefined ? [] : ["pnpm run prebuild"]),
			...steps.pre,
		],
		configs: steps.configs,
		post: [
			...steps.post,
			...(scripts.postbuild === undefined ? [] : ["pnpm run postbuild"]),
		],
	};
}

export type WorkspacePackage = Readonly<{
	name: string;
	dir: string;
	dependencies: readonly string[];
	steps: BuildSteps;
}>;

type Manifest = {
	name?: string;
	scripts?: Record<string, string>;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
};

export function turboBuildEdges(turboJson: string): Map<string, string[]> {
	const tasks = (
		JSON.parse(turboJson) as {
			tasks?: Record<string, { dependsOn?: readonly string[] }>;
		}
	).tasks;
	const edges = new Map<string, string[]>();
	for (const [task, config] of Object.entries(tasks ?? {})) {
		const owner = /^(.+)#build$/u.exec(task)?.[1];
		if (owner === undefined) continue;
		const deps = (config.dependsOn ?? []).flatMap((dep) => {
			const name = /^([^^$].*)#build$/u.exec(dep)?.[1];
			return name === undefined ? [] : [name];
		});
		if (deps.length > 0) edges.set(owner, deps);
	}
	return edges;
}

export function readWorkspace(root: string = REPO_ROOT): WorkspacePackage[] {
	const turboPath = join(root, "turbo.json");
	const edges = existsSync(turboPath)
		? turboBuildEdges(readFileSync(turboPath, "utf8"))
		: new Map<string, string[]>();
	const manifests = listPackageDirs(root).flatMap((dir) => {
		const manifest = JSON.parse(
			readFileSync(join(root, dir, "package.json"), "utf8"),
		) as Manifest;
		return manifest.name === undefined ? [] : [{ dir, manifest }];
	});
	const names = new Set(manifests.map(({ manifest }) => manifest.name));
	return manifests.map(({ dir, manifest }) => ({
		name: manifest.name ?? "",
		dir,
		dependencies: [
			...new Set([
				...Object.keys({
					...manifest.dependencies,
					...manifest.devDependencies,
					...manifest.peerDependencies,
					...manifest.optionalDependencies,
				}),
				...(edges.get(manifest.name ?? "") ?? []),
			]),
		].filter((name) => name !== manifest.name && names.has(name)),
		steps:
			manifest.scripts?.build === undefined
				? parseBuildScript("")
				: withLifecycle(
						parseBuildScript(manifest.scripts.build),
						manifest.scripts,
					),
	}));
}

export function selectBuild(
	packages: readonly WorkspacePackage[],
	requested: readonly string[],
): WorkspacePackage[] {
	const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
	const seeds =
		requested.length === 0
			? packages.filter((pkg) =>
					BUILD_ROOTS.some((prefix) => pkg.dir.startsWith(prefix)),
				)
			: requested.map((name) => {
					const pkg = byName.get(name);
					if (pkg === undefined) throw new Error(`unknown package ${name}`);
					return pkg;
				});
	const order: WorkspacePackage[] = [];
	const state = new Map<string, "visiting" | "done">();
	const visit = (pkg: WorkspacePackage): void => {
		const seen = state.get(pkg.name);
		if (seen === "done") return;
		if (seen === "visiting")
			throw new Error(`workspace dependency cycle at ${pkg.name}`);
		state.set(pkg.name, "visiting");
		for (const dep of pkg.dependencies) {
			const next = byName.get(dep);
			if (next !== undefined) visit(next);
		}
		state.set(pkg.name, "done");
		order.push(pkg);
	};
	for (const pkg of seeds) visit(pkg);
	return order.filter(
		(pkg) =>
			pkg.steps.pre.length + pkg.steps.configs.length + pkg.steps.post.length >
			0,
	);
}

type TsConfig = {
	extends?: string;
	compilerOptions?: { outDir?: string; rootDir?: string; noEmit?: boolean };
};

export type ResolvedConfig = Readonly<{
	outDir?: string | undefined;
	rootDirSet: boolean;
	noEmit: boolean;
}>;

export function resolveConfig(
	path: string,
	read: (path: string) => string = (file) => readFileSync(file, "utf8"),
): ResolvedConfig {
	let outDir: string | undefined;
	let rootDirSet = false;
	let noEmit: boolean | undefined;
	let current: string | undefined = path;
	while (current !== undefined) {
		const config = JSON.parse(read(current)) as TsConfig;
		const options = config.compilerOptions ?? {};
		if (outDir === undefined && options.outDir !== undefined)
			outDir = resolve(dirname(current), options.outDir);
		if (options.rootDir !== undefined) rootDirSet = true;
		if (noEmit === undefined && options.noEmit !== undefined)
			noEmit = options.noEmit;
		current =
			config.extends?.startsWith(".") === true
				? resolve(dirname(current), config.extends)
				: undefined;
	}
	return { outDir, rootDirSet, noEmit: noEmit === true };
}

export type Project = Readonly<{
	pkg: string;
	config: string;
	wrapper: string;
	buildInfo: string;
	resolved: ResolvedConfig;
}>;

export function wrapperPath(root: string, dir: string, config: string): string {
	return join(root, dir, CACHE_DIR, config);
}

export function projectsFor(
	root: string,
	pkg: WorkspacePackage,
	resolveFn: (path: string) => ResolvedConfig = resolveConfig,
): Project[] {
	return pkg.steps.configs.map((config) => {
		const wrapper = wrapperPath(root, pkg.dir, config);
		return {
			pkg: pkg.name,
			config,
			wrapper,
			buildInfo: wrapper.replace(/\.json$/u, ".tsbuildinfo"),
			resolved: resolveFn(join(root, pkg.dir, config)),
		};
	});
}

export type ProjectReference = Readonly<{ path: string }>;

export type WrapperConfig = Readonly<{
	extends: string;
	compilerOptions: Readonly<{
		composite: true;
		tsBuildInfoFile: string;
		rootDir?: string;
	}>;
	references: readonly ProjectReference[];
}>;

export type SolutionConfig = Readonly<{
	files: readonly string[];
	references: readonly ProjectReference[];
}>;

export function wrapperConfig(
	root: string,
	pkg: WorkspacePackage,
	project: Project,
	references: readonly Project[],
): WrapperConfig {
	const from = dirname(project.wrapper);
	const tsBuildInfoFile = `./${relative(from, project.buildInfo)}`;
	return {
		extends: relative(from, join(root, pkg.dir, project.config)),
		compilerOptions: project.resolved.rootDirSet
			? { composite: true, tsBuildInfoFile }
			: {
					composite: true,
					tsBuildInfoFile,
					rootDir: relative(from, join(root, pkg.dir)) || ".",
				},
		references: references.map((ref) => ({
			path: relative(from, ref.wrapper),
		})),
	};
}

export type BuildPlan = Readonly<{
	packages: readonly WorkspacePackage[];
	projects: ReadonlyMap<string, readonly Project[]>;
	wrappers: ReadonlyMap<string, WrapperConfig>;
	solution: SolutionConfig;
	solutionPath: string;
}>;

export function planBuild(
	root: string,
	packages: readonly WorkspacePackage[],
	resolveFn: (path: string) => ResolvedConfig = resolveConfig,
): BuildPlan {
	const projects = new Map(
		packages.map((pkg) => [pkg.name, projectsFor(root, pkg, resolveFn)]),
	);
	const emitting = (name: string): Project[] =>
		(projects.get(name) ?? []).filter((project) => !project.resolved.noEmit);
	const wrappers = new Map<string, WrapperConfig>();
	for (const pkg of packages) {
		const own = projects.get(pkg.name) ?? [];
		const upstream = pkg.dependencies.flatMap(emitting);
		own.forEach((project, index) => {
			const earlier = own.slice(0, index).filter((ref) => !ref.resolved.noEmit);
			wrappers.set(
				project.wrapper,
				wrapperConfig(root, pkg, project, [...upstream, ...earlier]),
			);
		});
	}
	const solutionPath = join(root, CACHE_DIR, "tsconfig.solution.json");
	return {
		packages,
		projects,
		wrappers,
		solutionPath,
		solution: {
			files: [],
			references: [...wrappers.keys()].map((path) => ({
				path: relative(dirname(solutionPath), path),
			})),
		},
	};
}

export function staleBuildInfo(
	projects: Iterable<Project>,
	exists: (path: string) => boolean = existsSync,
): string[] {
	const stale: string[] = [];
	for (const project of projects) {
		const outDir = project.resolved.outDir;
		if (project.resolved.noEmit || outDir === undefined) continue;
		if (!exists(outDir) && exists(project.buildInfo))
			stale.push(project.buildInfo);
	}
	return stale;
}

function writePlan(plan: BuildPlan): void {
	for (const [path, config] of [
		...plan.wrappers,
		[plan.solutionPath, plan.solution] as const,
	]) {
		mkdirSync(dirname(path), { recursive: true });
		const text = `${JSON.stringify(config, null, "\t")}\n`;
		if (!existsSync(path) || readFileSync(path, "utf8") !== text)
			writeFileSync(path, text);
	}
}

function run(
	command: string,
	args: readonly string[],
	cwd: string,
	root: string,
): void {
	const bin = [
		join(cwd, "node_modules", ".bin"),
		join(root, "node_modules", ".bin"),
	];
	const result = spawnSync(command, args, {
		cwd,
		stdio: "inherit",
		shell: args.length === 0,
		env: {
			...process.env,
			PATH: [...bin, process.env.PATH ?? ""].join(":"),
		},
	});
	if (result.status !== 0)
		throw new Error(
			`${relative(root, cwd) || "."}: ${[command, ...args].join(" ")} exited ${result.status ?? result.signal}`,
		);
}

function compile(
	root: string,
	projects: readonly string[],
	flags: readonly string[],
) {
	if (projects.length === 0) return;
	run("tsrs", ["-b", ...projects, ...flags], root, root);
}

export function dependencyClosure(
	plan: BuildPlan,
	name: string,
	workspace: readonly WorkspacePackage[] = plan.packages,
): Project[] {
	const byName = new Map(workspace.map((pkg) => [pkg.name, pkg]));
	const seen = new Set<string>();
	const walk = (current: string): void => {
		for (const dep of byName.get(current)?.dependencies ?? []) {
			if (seen.has(dep)) continue;
			seen.add(dep);
			walk(dep);
		}
	};
	walk(name);
	return [...seen].flatMap((dep) => plan.projects.get(dep) ?? []);
}

export function buildWorkspace(
	options: Readonly<{
		root?: string;
		packages?: readonly string[];
		builders?: number;
		clean?: boolean;
		noCheck?: boolean;
	}> = {},
): void {
	const root = options.root ?? REPO_ROOT;
	const flags = [
		"--builders",
		String(options.builders ?? availableParallelism()),
		...(options.noCheck ? ["--noCheck"] : []),
	];
	const workspace = readWorkspace(root);
	const plan = planBuild(root, selectBuild(workspace, options.packages ?? []));
	const all = [...plan.projects.values()].flat();
	for (const path of options.clean
		? all.map((project) => project.buildInfo)
		: staleBuildInfo(all))
		rmSync(path, { force: true });
	writePlan(plan);
	for (const pkg of plan.packages) {
		if (pkg.steps.pre.length === 0) continue;
		compile(
			root,
			dependencyClosure(plan, pkg.name, workspace).map(
				(project) => project.wrapper,
			),
			flags,
		);
		for (const step of pkg.steps.pre) run(step, [], join(root, pkg.dir), root);
	}
	compile(root, all.length === 0 ? [] : [plan.solutionPath], flags);
	for (const pkg of plan.packages)
		for (const step of pkg.steps.post) run(step, [], join(root, pkg.dir), root);
}

export function parseArgs(argv: readonly string[]): {
	packages: string[];
	clean: boolean;
	noCheck: boolean;
	builders?: number;
} {
	const packages: string[] = [];
	let clean = false;
	let noCheck = false;
	let builders: number | undefined;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--clean") clean = true;
		else if (arg === "--no-check") noCheck = true;
		else if (arg === "--filter" || arg === "--package") {
			const value = argv[++index];
			if (value === undefined) throw new Error(`${arg} needs a package name`);
			packages.push(value.replace(/\.\.\.$/u, ""));
		} else if (arg === "--builders") {
			builders = Number(argv[++index]);
			if (!Number.isInteger(builders) || builders < 1)
				throw new Error("--builders needs a positive integer");
		} else throw new Error(`unknown argument ${arg}`);
	}
	return builders === undefined
		? { packages, clean, noCheck }
		: { packages, clean, noCheck, builders };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	try {
		const started = performance.now();
		buildWorkspace(parseArgs(process.argv.slice(2)));
		console.error(
			`build-workspace: done in ${((performance.now() - started) / 1000).toFixed(1)}s`,
		);
	} catch (error) {
		console.error(`build-workspace: ${(error as Error).message}`);
		process.exitCode = 1;
	}
}
