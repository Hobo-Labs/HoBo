import { isBuiltin } from "node:module";
import { posix } from "node:path";
import {
	asObject,
	asText,
	type JsonObject,
	type JsonValue,
	parseJson,
} from "../ci/attestation.mts";
import { exportTarget } from "../ci/dependent-tests.mts";
import { packageName } from "../ci/job-scope.mts";
import { type RootImports, readRootImports } from "../lib/root-imports.mts";
import {
	matchesWorkspaceGlob,
	parseWorkspaceGlobs,
} from "../lib/workspace-packages.mts";
import { releaseSitePrebuildTurboArgs } from "../release/build-release-site-prebuild.mts";

export type TrackedRepo = Readonly<{
	files: ReadonlySet<string>;
	read: (path: string) => string | undefined;
}>;

type WorkspaceNode = Readonly<{
	name: string;
	dir: string;
	manifest: JsonObject;
	declared: ReadonlySet<string>;
}>;

export type WorkspaceGraph = Readonly<{
	byName: ReadonlyMap<string, WorkspaceNode>;
	byDir: ReadonlyMap<string, WorkspaceNode>;
	root: WorkspaceNode;
	rootImports: RootImports;
}>;

export type JobState = Readonly<{
	installed: Set<string>;
	built: Set<string>;
}>;

export type ImportProblem = Readonly<{ missing: string; neededBy: string }>;

type EagerImport = Readonly<{
	needs: "declared" | "installed" | "built";
	missing: string;
	owner: string;
	from: string;
}>;

export type JobCommand =
	| Readonly<{ kind: "script"; path: string }>
	| Readonly<{ kind: "text"; text: string; cwd: string; path?: string }>
	| Readonly<{ kind: "install"; filters: readonly string[] }>
	| Readonly<{ kind: "build"; filters: readonly string[]; itself: boolean }>
	| Readonly<{ kind: "own-build"; name: string }>;

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const SHELL = /\.(?:sh|bash)$/u;
const EAGER_IMPORT =
	/^(?:import|export)\s+(?!type\s)(?:[^'"`;]*?\s+from\s*)?["']([^"'\n]+)["']/gmu;
const AWAITED_IMPORT =
	/^(?:export\s+)?(?:(?:const|let|var)\s[^=]*=\s*)?await\s+import\(\s*["']([^"'\n]+)["']/gmu;
const REQUIRED_IMPORT =
	/^(?:export\s+)?(?:const|let|var)\s[^=\n]*=\s*createRequire\(\s*import\.meta\.url\s*,?\s*\)\(\s*["']([^"'\n]+)["']/gmu;
const SEPARATOR = /\n|&&|\|\||[;|]/u;
const TASK_FILE = /^(?:mise\.toml|\.mise\/tasks\/[^/]+\.toml)$/u;
const ROOT = ".";
const CLI_BUILD = ["@hobo/cli"];
const SCRIPT_SWAPS = new Map([
	[".js", [".ts", ".tsx"]],
	[".mjs", [".mts"]],
	[".cjs", [".cts"]],
]);

const DEPENDENCY_FIELDS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
] as const;

function workspaceNode(dir: string, manifest: JsonObject): WorkspaceNode {
	return {
		name: asText(manifest.name) ?? dir,
		dir,
		manifest,
		declared: new Set(
			DEPENDENCY_FIELDS.flatMap((field) =>
				Object.hasOwn(manifest, field)
					? Object.keys(asObject(manifest[field]) ?? {})
					: [],
			),
		),
	};
}

function manifestAt(repo: TrackedRepo, dir: string): JsonObject {
	const text = repo.read(posix.join(dir, "package.json"));
	return (text === undefined ? undefined : asObject(parseJson(text))) ?? {};
}

export function workspaceGraph(repo: TrackedRepo): WorkspaceGraph {
	const globs = parseWorkspaceGlobs(repo.read("pnpm-workspace.yaml") ?? "");
	const nodes = [...repo.files]
		.filter((path) => posix.basename(path) === "package.json")
		.map((path) => posix.dirname(path))
		.filter((dir) => dir !== ROOT && matchesWorkspaceGlob(dir, globs))
		.map((dir) => workspaceNode(dir, manifestAt(repo, dir)));
	return {
		byName: new Map(nodes.map((node) => [node.name, node])),
		byDir: new Map(nodes.map((node) => [node.dir, node])),
		root: workspaceNode(ROOT, manifestAt(repo, ROOT)),
		rootImports: readRootImports(repo.read("package.json")),
	};
}

function ownerOf(graph: WorkspaceGraph, path: string): WorkspaceNode {
	for (let dir = posix.dirname(path); dir !== ROOT; dir = posix.dirname(dir)) {
		const node = graph.byDir.get(dir);
		if (node) return node;
	}
	return graph.root;
}

function buildClosure(
	graph: WorkspaceGraph,
	names: Iterable<string>,
): ReadonlySet<string> {
	const closure = new Set<string>();
	const queue = [...names];
	for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
		const node = graph.byName.get(name);
		if (!node || closure.has(name)) continue;
		closure.add(name);
		queue.push(...node.declared);
	}
	return closure;
}

export function filteredPackages(
	graph: WorkspaceGraph,
	filters: readonly string[],
	itself: boolean,
): ReadonlySet<string> {
	if (filters.length === 0) return new Set(graph.byName.keys());
	const selected = new Set<string>();
	for (const filter of filters) {
		const dependenciesOnly = filter.endsWith("^...") || !itself;
		const body = filter.replace(/\^?\.{3}$/u, "");
		const nodes = body.startsWith("./")
			? [...graph.byDir.values()].filter((node) =>
					posix.matchesGlob(node.dir, body.slice(2)),
				)
			: [graph.byName.get(body)].filter((node) => node !== undefined);
		for (const node of nodes)
			for (const name of buildClosure(
				graph,
				dependenciesOnly ? node.declared : [node.name],
			))
				selected.add(name);
	}
	return selected;
}

function trackedModule(repo: TrackedRepo, path: string): string | undefined {
	if (repo.files.has(path)) return path;
	const extension = posix.extname(path);
	return (SCRIPT_SWAPS.get(extension) ?? [])
		.map((swap) => `${path.slice(0, -extension.length)}${swap}`)
		.find((swapped) => repo.files.has(swapped));
}

function eagerSpecifiers(source: string): readonly string[] {
	return [EAGER_IMPORT, AWAITED_IMPORT, REQUIRED_IMPORT].flatMap((pattern) =>
		[...source.matchAll(pattern)].map((match) => match[1] ?? ""),
	);
}

type BareImport = Readonly<{
	imports: readonly EagerImport[];
	target?: string;
}>;

function bareImport(
	graph: WorkspaceGraph,
	from: string,
	specifier: string,
): BareImport {
	const owner = ownerOf(graph, from);
	const name = packageName(specifier);
	const resolver =
		owner.name === name || owner.declared.has(name) ? owner : graph.root;
	if (resolver.name !== name && !resolver.declared.has(name))
		return {
			imports: [{ needs: "declared", missing: name, owner: owner.name, from }],
		};
	const imports: EagerImport[] =
		resolver.name === name
			? []
			: [{ needs: "installed", missing: name, owner: resolver.name, from }];
	const node = graph.byName.get(name);
	if (!node) return { imports };
	const subpath = `.${specifier.slice(name.length)}`;
	const target = exportTarget(node.manifest, subpath);
	return target === undefined
		? { imports }
		: { imports, target: posix.normalize(posix.join(node.dir, target)) };
}

export function eagerImports(
	repo: TrackedRepo,
	graph: WorkspaceGraph,
	entry: string,
): readonly EagerImport[] {
	if (!repo.files.has(entry))
		return [
			{
				needs: "built",
				missing: entry,
				owner: ownerOf(graph, entry).name,
				from: "run step",
			},
		];
	const seen = new Set<string>();
	const imports: EagerImport[] = [];
	const queue = [entry];
	for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
		if (seen.has(file)) continue;
		seen.add(file);
		if (!CODE.test(file)) continue;
		for (const specifier of eagerSpecifiers(repo.read(file) ?? "")) {
			if (isBuiltin(specifier)) continue;
			let target: string | undefined;
			if (specifier.startsWith("#")) target = graph.rootImports.get(specifier);
			else if (specifier.startsWith("."))
				target = posix.normalize(posix.join(posix.dirname(file), specifier));
			else {
				const bare = bareImport(graph, file, specifier);
				imports.push(...bare.imports);
				target = bare.target;
			}
			if (target === undefined) continue;
			const tracked = trackedModule(repo, target);
			if (tracked !== undefined) queue.push(tracked);
			else
				imports.push({
					needs: "built",
					missing: target,
					owner: ownerOf(graph, target).name,
					from: file,
				});
		}
	}
	return imports;
}

const UNMET = {
	declared: "no manifest declares it for",
	installed: "no earlier step installs the dependencies of",
	built: "no earlier step builds",
} satisfies Record<EagerImport["needs"], string>;

export function importProblems(
	imports: readonly EagerImport[],
	state: JobState,
): ImportProblem[] {
	return imports
		.filter(
			({ needs, owner }) => needs === "declared" || !state[needs].has(owner),
		)
		.map(({ needs, missing, owner, from }) => ({
			missing: `${missing}: ${UNMET[needs]} ${owner}`,
			neededBy: from,
		}));
}

function tomlStrings(text: string): readonly string[] {
	return [...text.matchAll(/"((?:\\.|[^"\\])*)"|'([^'\n]*)'/gu)].map(
		([, basic, literal]) =>
			literal ?? (basic ?? "").replace(/\\(["\\])/gu, "$1"),
	);
}

type MiseTask = Readonly<{
	depends: readonly string[];
	run: readonly string[];
}>;

function miseTasks(repo: TrackedRepo): ReadonlyMap<string, MiseTask> {
	const tasks = new Map<string, MiseTask>();
	for (const path of [...repo.files].filter((file) => TASK_FILE.test(file)))
		for (const [
			,
			header = "",
			body = "",
		] of `\n${repo.read(path) ?? ""}`.matchAll(
			/\n\[(?!\[)([^\]\n]+)\]\n([\s\S]*?)(?=\n\[|$)/gu,
		)) {
			const name = header.replace(/^tasks\./u, "").replace(/^"|"$/gu, "");
			if (path === "mise.toml" && !header.startsWith("tasks.")) continue;
			const field = (key: string) =>
				tomlStrings(
					new RegExp(
						`^${key}\\s*=\\s*(\\[[\\s\\S]*?^\\]|\\[.*\\]|.+)$`,
						"mu",
					).exec(body)?.[1] ?? "",
				);
			tasks.set(name, { depends: field("depends"), run: field("run") });
		}
	return tasks;
}

function taskText(
	tasks: ReadonlyMap<string, MiseTask>,
	name: string,
	seen = new Set<string>(),
): string {
	const task = tasks.get(name);
	if (!task || seen.has(name)) return "";
	seen.add(name);
	return [
		...task.depends.map((dependency) => taskText(tasks, dependency, seen)),
		...task.run,
	].join("\n");
}

function flagValues(words: readonly string[], flag: string): string[] {
	return words.flatMap((word, index) => {
		if (word.startsWith(`${flag}=`)) return [word.slice(flag.length + 1)];
		return word === flag ? [words[index + 1] ?? ""] : [];
	});
}

function scriptText(node: WorkspaceNode, name: string): string | undefined {
	const scripts = asObject(node.manifest.scripts) ?? {};
	return (
		[scripts[`pre${name}`], scripts[name], scripts[`post${name}`]]
			.flatMap((script: JsonValue | undefined) => asText(script) ?? [])
			.join("\n") || undefined
	);
}

export function createCommandReader(repo: TrackedRepo, graph: WorkspaceGraph) {
	const tasks = miseTasks(repo);

	function scriptRun(node: WorkspaceNode, name: string): JobCommand[] {
		const text = scriptText(node, name);
		if (text === undefined) return [];
		const commands: JobCommand[] = [{ kind: "text", text, cwd: node.dir }];
		if (name === "build") commands.push({ kind: "own-build", name: node.name });
		return commands;
	}

	function pnpmCommands(words: readonly string[], cwd: string): JobCommand[] {
		const at = words.findIndex(
			(word, index) =>
				!word.startsWith("-") &&
				!["--filter", "--dir", "-C"].includes(words[index - 1] ?? ""),
		);
		const filters = flagValues(words.slice(0, at), "--filter");
		const [verb, ...rest] = words.slice(at);
		if (at === -1 || verb === undefined) return [];
		if (verb === "install")
			return [
				{
					kind: "install",
					filters: [...filters, ...flagValues(rest, "--filter")],
				},
			];
		const nodes =
			filters.length === 0
				? [graph.byDir.get(cwd) ?? graph.root]
				: filters.flatMap((filter) => graph.byName.get(filter) ?? []);
		if (verb === "exec")
			return nodes.flatMap((node) => wordCommands(rest, node.dir));
		const name =
			verb === "run" ? rest.find((word) => !word.startsWith("-")) : verb;
		return name === undefined
			? []
			: nodes.flatMap((node) => scriptRun(node, name));
	}

	function buildCommands(words: readonly string[]): JobCommand[] {
		const filters = flagValues(words, "--filter");
		const verbs = words.filter((word) => !word.startsWith("-"));
		if (verbs.includes("build") || verbs.includes("test"))
			return [{ kind: "build", filters, itself: true }];
		return verbs.includes("typecheck")
			? [{ kind: "build", filters, itself: false }]
			: [];
	}

	function scriptEffects(
		path: string,
		words: readonly string[],
		cwd: string,
	): JobCommand[] {
		switch (path) {
			case "scripts/ci/pnpm-install.mts":
				return [{ kind: "install", filters: [] }];
			case "scripts/ci/root-build.mts":
				return buildCommands(words);
			case "scripts/dev/ensure-built.mts":
				return buildCommands([
					"build",
					`--filter=${(graph.byDir.get(cwd) ?? graph.root).name}`,
				]);
			case "scripts/dev/build-workspace.mts":
				return buildCommands(["build", ...words]);
			case "scripts/ci/build-release-cli.mts":
				return [{ kind: "build", filters: CLI_BUILD, itself: true }];
			case "scripts/release/release-build-cli.mts":
				return words.includes("restore")
					? [{ kind: "build", filters: CLI_BUILD, itself: true }]
					: [];
			case "scripts/release/build-release-site-prebuild.mts":
				return buildCommands(
					releaseSitePrebuildTurboArgs(words.includes("--with-cli")),
				);
			default:
				return [];
		}
	}

	function trackedPath(word: string, cwd: string): string | undefined {
		const path = posix.normalize(posix.join(cwd, word));
		return repo.files.has(path) ? path : undefined;
	}

	function modulePath(word: string, cwd: string): string | undefined {
		if (!CODE.test(word)) return undefined;
		const path = posix.normalize(posix.join(cwd, word));
		const owner = ownerOf(graph, path);
		return repo.files.has(path) ||
			(owner !== graph.root && path.startsWith(`${owner.dir}/dist/`))
			? path
			: undefined;
	}

	function nodeCommands(words: readonly string[], cwd: string): JobCommand[] {
		const run = flagValues(words, "--run")[0];
		if (run !== undefined)
			return scriptRun(graph.byDir.get(cwd) ?? graph.root, run);
		const scripts: string[] = [];
		const preloads: string[] = [];
		for (const [index, word] of words.entries()) {
			const path = modulePath(word.replace(/^--import=/u, ""), cwd);
			if (path === undefined) continue;
			if (words[index - 1] === "--import" || word.startsWith("--import="))
				preloads.push(path);
			else if (scripts.length === 0 || words.includes("--test"))
				scripts.push(path);
		}
		return [
			...[...preloads, ...scripts].map(
				(path): JobCommand => ({ kind: "script", path }),
			),
			...scripts.flatMap((path) => scriptEffects(path, words, cwd)),
		];
	}

	function wordCommands(words: readonly string[], cwd: string): JobCommand[] {
		const at = words.findIndex(
			(word) =>
				["node", "pnpm", "turbo", "mise", "bash", "sh", "source"].includes(
					word,
				) || SHELL.test(word),
		);
		if (at === -1) return [];
		const rest = words.slice(at + 1);
		switch (words[at]) {
			case "node":
				return nodeCommands(rest, cwd);
			case "pnpm":
				return pnpmCommands(rest, cwd);
			case "turbo":
				return buildCommands(rest);
			case "mise": {
				const separator = rest.indexOf("--");
				if (rest[0] === "exec" || rest[0] === "x")
					return wordCommands(rest.slice(separator + 1), cwd);
				const task = rest.find((word) => tasks.has(word));
				return rest[0] === "run" && task !== undefined
					? [{ kind: "text", text: taskText(tasks, task), cwd: ROOT }]
					: [];
			}
			default: {
				const path = words
					.slice(at)
					.map((word) => trackedPath(word, cwd))
					.find(
						(candidate) => candidate !== undefined && SHELL.test(candidate),
					);
				return path === undefined
					? []
					: [{ kind: "text", text: repo.read(path) ?? "", cwd, path }];
			}
		}
	}

	return (text: string, cwd: string): JobCommand[] =>
		text
			.replace(/\\\n/gu, " ")
			.split(SEPARATOR)
			.flatMap((segment) => {
				const words = segment
					.replace(/["'()]/gu, " ")
					.split(/\s+/u)
					.filter((word) => word !== "");
				return wordCommands(words, cwd);
			});
}

export function installedPackages(
	graph: WorkspaceGraph,
	filters: readonly string[],
): ReadonlySet<string> {
	const all = filters.length === 0;
	const packages = new Set(
		filteredPackages(
			graph,
			filters.filter((filter) => filter !== ROOT),
			true,
		),
	);
	if (!all && filters.every((filter) => filter === ROOT)) packages.clear();
	if (all || filters.includes(ROOT)) packages.add(graph.root.name);
	return packages;
}
