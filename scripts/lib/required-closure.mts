import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
	type RootImports,
	readRootImports,
	relativeSpecifier,
} from "./root-imports.mts";

export type SparseRepo = Readonly<{
	files: ReadonlySet<string>;
	read: (path: string) => string | undefined;
}>;

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const SHELL = /\.(?:sh|bash)$/u;
const RUN_TOKEN =
	/(?:\$\{\{\s*github\.workspace\s*\}\}\/|\$\{?GITHUB_WORKSPACE\}?\/)?(?:\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*/gu;
const WORKSPACE_PREFIX =
	/^(?:\$\{\{\s*github\.workspace\s*\}\}\/|\$\{?GITHUB_WORKSPACE\}?\/)/u;
const STATIC_IMPORT =
	/(?<!["'`])\b(import|export)\s+(type\s+)?(?:[^'"`;]*?\s+from\s*)?(["'])([^"'\n]+)\3/gu;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*(["'])([^"'\n]+)\1\s*\)/gu;
const FILE_RELATIVE_CALL =
	/\b(?:join|resolve)\(\s*(?:import\.meta\.dirname|__dirname)\s*,([^()]*)\)/gu;
const MODULE_URL =
	/\bnew\s+URL\(\s*(["'`])([^"'`$\n]+)\1\s*,\s*import\.meta\.url\s*\)/gu;
const CWD_READ =
	/\b(read(?:File|FileSync|Text|Json|JsonFile)?)\(\s*(["'`])([^"'`$\n]+)\2/gu;
const MESSAGE = /\b(?:echo|printf)\b[^;|&\n]*/gu;
const ASSIGNMENT =
	/^\s*(?:export\s+|local\s+)?(\w+)=["']?([\w@./-]+)["']?\s*$/gmu;
const EXISTENCE_TEST =
	/(?:^|\s)-[efdrsxL]\s+["']?(\$\{?\w+\}?|[\w@./-]+)["']?/gmu;
const LINE_COMMENT = /(^|[^:\\])\/\/.*$/gmu;
const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//gu;
const LOADER_SWAPS = new Map([
	[".js", [".ts", ".tsx"]],
	[".mjs", [".mts"]],
	[".cjs", [".cts"]],
]);

function stripComments(source: string): string {
	return source.replace(BLOCK_COMMENT, "").replace(LINE_COMMENT, "$1");
}

function resolveModule(
	repo: SparseRepo,
	from: string,
	specifier: string,
): string | undefined {
	if (!specifier.startsWith("./") && !specifier.startsWith("../"))
		return undefined;
	const path = posix.normalize(posix.join(posix.dirname(from), specifier));
	if (repo.files.has(path)) return path;
	const extension = posix.extname(path);
	for (const swap of LOADER_SWAPS.get(extension) ?? []) {
		const swapped = `${path.slice(0, -extension.length)}${swap}`;
		if (repo.files.has(swapped)) return swapped;
	}
	return path;
}

function moduleEdges(
	repo: SparseRepo,
	file: string,
	rootImports: RootImports,
): string[] {
	const source = stripComments(repo.read(file) ?? "");
	const edges: string[] = [];
	const follow = (written: string) => {
		const specifier = relativeSpecifier(rootImports, file, written);
		if (specifier !== written) edges.push("package.json");
		const resolved = resolveModule(repo, file, specifier);
		if (resolved) edges.push(resolved);
	};
	for (const match of source.matchAll(STATIC_IMPORT))
		if (match[2] === undefined) follow(match[4] ?? "");
	for (const match of source.matchAll(DYNAMIC_IMPORT)) follow(match[2] ?? "");
	return edges;
}

function literalRun(args: string): string | undefined {
	const parts: string[] = [];
	for (const arg of args.split(",")) {
		const literal = /^\s*(["'`])([^"'`$]*)\1\s*$/u.exec(arg)?.[2];
		if (literal === undefined)
			return parts.length > 0 ? parts.join("/") : undefined;
		parts.push(literal);
	}
	return parts.length > 0 ? parts.join("/") : undefined;
}

function trackedData(
	repo: SparseRepo,
	base: string,
	literal: string,
): string | undefined {
	const trimmed = literal.trim();
	if (trimmed === "" || /[\s*{]/u.test(trimmed)) return undefined;
	const path = posix.normalize(posix.join(base, trimmed));
	if (path.startsWith("../")) return undefined;
	return repo.files.has(path) && !CODE.test(path) ? path : undefined;
}

function dataFiles(repo: SparseRepo, file: string, entry: boolean): string[] {
	const source = stripComments(repo.read(file) ?? "");
	const found = new Set<string>();
	const add = (path: string | undefined) => {
		if (path !== undefined) found.add(path);
	};
	for (const [, args = ""] of source.matchAll(FILE_RELATIVE_CALL)) {
		const run = literalRun(args);
		if (run !== undefined) add(trackedData(repo, posix.dirname(file), run));
	}
	for (const [, , literal = ""] of source.matchAll(MODULE_URL))
		add(trackedData(repo, posix.dirname(file), literal));
	if (entry)
		for (const [, , , literal = ""] of source.matchAll(CWD_READ))
			add(trackedData(repo, ".", literal));
	return [...found];
}

export function shellCode(text: string): string {
	return text
		.split("\n")
		.filter((line) => !/^\s*#/u.test(line))
		.map((line) => line.replace(/\s#\s.*$/u, "").replace(MESSAGE, ""))
		.join("\n");
}

function existenceTested(code: string): ReadonlySet<string> {
	const assigned = new Map<string, string>();
	for (const [, name = "", value = ""] of code.matchAll(ASSIGNMENT))
		assigned.set(name, value);
	const tested = new Set<string>();
	for (const [, operand = ""] of code.matchAll(EXISTENCE_TEST)) {
		const variable = /^\$\{?(\w+)\}?$/u.exec(operand)?.[1];
		const path = variable === undefined ? operand : assigned.get(variable);
		if (path !== undefined) tested.add(posix.normalize(path));
	}
	return tested;
}

export function shellPaths(text: string, cwd: string): string[] {
	const code = shellCode(text);
	const tested = existenceTested(code);
	const found = new Set<string>();
	for (const [token] of code.matchAll(RUN_TOKEN)) {
		const bare = posix.normalize(token.replace(WORKSPACE_PREFIX, ""));
		if (tested.has(bare)) continue;
		const path = posix.normalize(posix.join(cwd, bare));
		if (!path.startsWith("../")) found.add(path);
	}
	return [...found];
}

export function shellReferences(repo: SparseRepo, text: string): string[] {
	return shellPaths(text, ".").filter((path) => repo.files.has(path));
}

export function requiredClosure(
	repo: SparseRepo,
	roots: readonly string[],
): ReadonlyMap<string, string> {
	const neededBy = new Map<string, string>();
	const queue: string[] = [];
	const visit = (path: string, by: string) => {
		if (neededBy.has(path)) return;
		neededBy.set(path, by);
		queue.push(path);
	};
	const rootImports = readRootImports(repo.read("package.json"));
	const entries = new Set(roots);
	for (const root of roots) visit(root, "run step");
	while (queue.length > 0) {
		const file = queue.shift() ?? "";
		if (!repo.files.has(file)) continue;
		if (CODE.test(file)) {
			for (const edge of moduleEdges(repo, file, rootImports))
				visit(edge, file);
			for (const data of dataFiles(repo, file, entries.has(file)))
				visit(data, file);
		} else if (SHELL.test(file))
			for (const path of shellReferences(repo, repo.read(file) ?? "")) {
				entries.add(path);
				visit(path, file);
			}
	}
	return neededBy;
}

export function gitRepo(root: string): SparseRepo {
	const listed = execFileSync("git", ["ls-files", "-z"], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	});
	const files = new Set(listed.split("\0").filter(Boolean));
	return {
		files,
		read: (path) => {
			try {
				return readFileSync(join(root, path), "utf8");
			} catch {
				return undefined;
			}
		},
	};
}
