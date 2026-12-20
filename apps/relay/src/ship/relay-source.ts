import { spawnSync } from "node:child_process";
import { join, posix } from "node:path";
import {
	type PinnedGitSource,
	pinnedGitEnvironment,
	readPinnedGitLinks,
	readPinnedGitSource,
} from "./pinned-git-source.js";

const RELAY_ROOT_INPUTS = [
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"turbo.json",
	"tsconfig.base.json",
	"tsconfig.json",
	"biome.json",
] as const;
const OPTIONAL_ROOT_INPUTS = [
	".npmrc",
	".pnpmfile.cjs",
	".pnpmfile.mjs",
] as const;

const tagOf = Object.prototype.toString;

function isJsonString<T>(value: T): value is T & string {
	return tagOf.call(value) === "[object String]";
}

function unquote(value: string): string {
	if (value.startsWith("'") && value.endsWith("'"))
		return value.slice(1, -1).replaceAll("''", "'");
	if (value.startsWith('"') && value.endsWith('"')) {
		const parsed: unknown = JSON.parse(value);
		if (!isJsonString(parsed)) throw new Error("Invalid lockfile string.");
		return parsed;
	}
	return value;
}

export function pnpmWorkspaceClosure(
	text: string,
	roots: readonly string[],
): string[] {
	if (!/^lockfileVersion: ['"]?9\.0['"]?\s*$/mu.test(text))
		throw new Error("The relay source requires a pnpm v9 lockfile.");
	const links = new Map<string, string[]>();
	let section = "";
	let current: string | undefined;
	for (const line of text.split("\n")) {
		if (/^\S/u.test(line)) {
			section = line.replace(/:.*/u, "");
			current = undefined;
			continue;
		}
		if (section !== "importers") continue;
		const header = /^ {2}(\S.*?):(?: .*)?$/u.exec(line);
		if (header?.[1] !== undefined) {
			current = unquote(header[1]);
			if (links.has(current))
				throw new Error("The lockfile has duplicate importers.");
			links.set(current, []);
			continue;
		}
		const version = /^ {8}version: (.+)$/u.exec(line);
		if (current === undefined || version?.[1] === undefined) continue;
		const value = unquote(version[1].trim());
		if (!value.startsWith("link:")) continue;
		const next = posix.normalize(posix.join(current, value.slice(5)));
		if (next === ".." || next.startsWith("../") || posix.isAbsolute(next))
			throw new Error("A workspace link escapes the repository.");
		links.get(current)?.push(next);
	}
	const seen = new Set<string>();
	const queue = [...roots];
	for (let dir = queue.pop(); dir !== undefined; dir = queue.pop()) {
		if (seen.has(dir)) continue;
		const dependencies = links.get(dir);
		if (dependencies === undefined)
			throw new Error("A workspace importer is missing from the lockfile.");
		seen.add(dir);
		queue.push(...dependencies);
	}
	return [...seen].sort();
}

function treeEntries(
	cwd: string,
	sha: string,
	dir: string,
	env: NodeJS.ProcessEnv,
): string[] {
	const listing = spawnSync(
		"git",
		[
			"ls-tree",
			"-z",
			"--name-only",
			"--end-of-options",
			sha,
			...(dir === "" ? [] : [`:(literal)${dir}/`]),
		],
		{
			cwd,
			env,
			encoding: "utf8",
			maxBuffer: 1024 * 1024,
			timeout: 30_000,
		},
	);
	if (listing.status !== 0 || listing.error !== undefined)
		throw new Error("The pinned submodule tree could not be read.");
	return listing.stdout.split("\0").filter(Boolean);
}

const MAX_SUBMODULE_DEPTH = 8;

function readPinnedTree(
	root: string,
	sha: string,
	paths: readonly string[],
	env: NodeJS.ProcessEnv,
	depth: number,
): PinnedGitSource["files"][number][] {
	if (depth > MAX_SUBMODULE_DEPTH)
		throw new Error("The relay source nests submodules too deeply.");
	const gitlinkPins = readPinnedGitLinks({ cwd: root, sha });
	const mounts = [...gitlinkPins.keys()].sort((a, b) => b.length - a.length);
	const repoPaths: string[] = [];
	const submodulePaths = new Map<string, string[]>();
	const pending = [...paths];
	for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
		const mount = mounts.find(
			(link) => path === link || path.startsWith(`${link}/`),
		);
		if (mount === undefined) {
			if (mounts.some((link) => link.startsWith(`${path}/`)))
				pending.push(...treeEntries(root, sha, path, env));
			else repoPaths.push(path);
		} else {
			const stripped = path.slice(mount.length + 1);
			const group = submodulePaths.get(mount);
			if (group === undefined) submodulePaths.set(mount, [stripped]);
			else group.push(stripped);
		}
	}
	const files =
		repoPaths.length === 0
			? []
			: [...readPinnedGitSource({ cwd: root, sha, paths: repoPaths }).files];
	for (const mount of [...submodulePaths.keys()].sort()) {
		const pin = gitlinkPins.get(mount) ?? "";
		const cwd = join(root, mount);
		const selected = submodulePaths.get(mount) ?? [];
		const nested = readPinnedTree(
			cwd,
			pin,
			selected.includes("") ? treeEntries(cwd, pin, "", env) : selected,
			env,
			depth + 1,
		);
		for (const file of nested)
			files.push({ ...file, path: posix.join(mount, file.path) });
	}
	return files;
}

export function readRelaySource(cwd: string, sha: string): PinnedGitSource {
	const env = pinnedGitEnvironment();
	const rootResult = spawnSync("git", ["rev-parse", "--show-toplevel"], {
		cwd,
		env,
		encoding: "utf8",
		maxBuffer: 16_384,
		timeout: 30_000,
	});
	if (rootResult.status !== 0 || rootResult.error !== undefined)
		throw new Error("The relay source repository is unavailable.");
	const root = rootResult.stdout.replace(/\r?\n$/u, "");
	const lock = readPinnedGitSource({
		cwd: root,
		sha,
		paths: ["pnpm-lock.yaml"],
	});
	const text = lock.files[0]?.content.toString("utf8");
	if (text === undefined)
		throw new Error("The pinned relay lockfile is missing.");
	const directories = pnpmWorkspaceClosure(text, [".", "apps/relay"]).filter(
		(dir) => dir !== ".",
	);
	const optional = spawnSync(
		"git",
		[
			"ls-tree",
			"-z",
			"--name-only",
			"--end-of-options",
			sha,
			...OPTIONAL_ROOT_INPUTS,
		],
		{
			cwd: root,
			env,
			encoding: "utf8",
			maxBuffer: 16_384,
			timeout: 30_000,
		},
	);
	if (optional.status !== 0 || optional.error !== undefined)
		throw new Error("Optional workspace inputs could not be read.");
	const optionalPaths = optional.stdout.split("\0").filter(Boolean);
	if (
		optionalPaths.some(
			(path) => !OPTIONAL_ROOT_INPUTS.some((known) => known === path),
		)
	)
		throw new Error("Invalid optional workspace input.");
	const files = readPinnedTree(
		root,
		sha,
		[...RELAY_ROOT_INPUTS, ...optionalPaths, ...directories],
		env,
		0,
	);
	return { commit: sha, files };
}
