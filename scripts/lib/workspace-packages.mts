import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

export type WorkspaceLookup = {
	readonly root?: string;
	readonly globs?: readonly string[];
	readonly exists?: (path: string) => boolean;
};

export function parseWorkspaceGlobs(yaml: string): string[] {
	const globs: string[] = [];
	let inPackages = false;
	for (const line of yaml.split(/\r?\n/u)) {
		if (/^packages:\s*$/u.test(line)) {
			inPackages = true;
			continue;
		}
		if (!inPackages) continue;
		const entry = /^\s+-\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/u.exec(line);
		if (entry?.[1]) {
			if (!entry[1].startsWith("!")) globs.push(entry[1].replace(/\/+$/u, ""));
			continue;
		}
		if (/^\S/u.test(line)) break;
	}
	return globs;
}

export function parseWorkspaceMap(
	yaml: string,
	setting: string,
): Record<string, string> {
	const entries: Array<[string, string]> = [];
	let inSetting = false;
	for (const line of yaml.split(/\r?\n/u)) {
		if (/^\S/u.test(line)) inSetting = line.trimEnd() === `${setting}:`;
		if (!inSetting) continue;
		const entry =
			/^ {2}(?:"([^"]+)"|([^\s"':#]+)): +(?:"([^"]*)"|([^\s"'#]+))\s*$/u.exec(
				line,
			);
		const key = entry?.[1] ?? entry?.[2];
		const value = entry?.[3] ?? entry?.[4];
		if (key !== undefined && value !== undefined) entries.push([key, value]);
		else if (/^\s+\S/u.test(line))
			throw new Error(`pnpm-workspace.yaml ${setting}: cannot read "${line}"`);
	}
	return Object.fromEntries(entries);
}

export function readWorkspaceMap(
	root: string,
	setting: string,
): Record<string, string> {
	return parseWorkspaceMap(
		readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
		setting,
	);
}

export function readWorkspaceGlobs(root: string = REPO_ROOT): string[] {
	const path = join(root, "pnpm-workspace.yaml");
	if (!existsSync(path)) return [];
	return parseWorkspaceGlobs(readFileSync(path, "utf8"));
}

function segmentsOf(path: string): string[] {
	return path
		.replaceAll("\\", "/")
		.split("/")
		.filter((segment) => segment !== "" && segment !== ".");
}

const patterns = new Map<string, readonly string[]>();

function patternOf(glob: string): readonly string[] {
	const known = patterns.get(glob);
	if (known) return known;
	const pattern = segmentsOf(glob);
	patterns.set(glob, pattern);
	return pattern;
}

function segmentMatches(pattern: string, segment: string): boolean {
	if (pattern === "*") return !segment.startsWith(".");
	if (!pattern.includes("*")) return pattern === segment;
	const source = pattern
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
		.join("[^/]*");
	return new RegExp(`^${source}$`, "u").test(segment);
}

function prefixMatches(pattern: readonly string[], dir: readonly string[]) {
	return dir.every((segment, index) => {
		const part = pattern[index];
		return part !== undefined && segmentMatches(part, segment);
	});
}

export function matchesWorkspaceGlob(
	dir: string,
	globs: readonly string[],
): boolean {
	const segments = segmentsOf(dir);
	return globs.some((glob) => {
		const pattern = patternOf(glob);
		return (
			pattern.length === segments.length && prefixMatches(pattern, segments)
		);
	});
}

export function isWorkspaceContainer(
	dir: string,
	globs: readonly string[],
): boolean {
	const segments = segmentsOf(dir);
	return globs.some((glob) => {
		const pattern = patternOf(glob);
		return pattern.length > segments.length && prefixMatches(pattern, segments);
	});
}

export function isWorkspaceSlot(
	dir: string,
	globs: readonly string[],
): boolean {
	return (
		globs.includes(dir) ||
		(matchesWorkspaceGlob(dir, globs) && !isWorkspaceContainer(dir, globs))
	);
}

export function workspaceSlotFor(
	path: string,
	globs: readonly string[],
): string | undefined {
	const segments = segmentsOf(path);
	let depth = 0;
	for (const glob of globs) {
		const pattern = patternOf(glob);
		if (pattern.length <= depth || pattern.length > segments.length) continue;
		if (
			pattern.every((part, index) =>
				segmentMatches(part, segments[index] ?? ""),
			)
		)
			depth = pattern.length;
	}
	if (!depth) return undefined;
	const dir = segments.slice(0, depth).join("/");
	return isWorkspaceSlot(dir, globs) ? dir : undefined;
}

export function packageDirFor(
	path: string,
	lookup: WorkspaceLookup = {},
): string | undefined {
	const root = lookup.root ?? REPO_ROOT;
	const globs = lookup.globs ?? readWorkspaceGlobs(root);
	const exists =
		lookup.exists ?? ((file: string) => existsSync(join(root, file)));
	const dir = workspaceSlotFor(path, globs);
	return dir && exists(`${dir}/package.json`) ? dir : undefined;
}

function childDirectories(absolute: string): string[] {
	try {
		return readdirSync(absolute, { withFileTypes: true })
			.filter(
				(entry) =>
					entry.isDirectory() &&
					entry.name !== "node_modules" &&
					!entry.name.startsWith("."),
			)
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

export function expandWorkspaceGlob(
	glob: string,
	root: string = REPO_ROOT,
): string[] {
	let dirs = [""];
	for (const pattern of segmentsOf(glob)) {
		dirs = dirs.flatMap((dir) =>
			pattern.includes("*")
				? childDirectories(join(root, dir))
						.filter((name) => segmentMatches(pattern, name))
						.map((name) => posix.join(dir, name))
				: [posix.join(dir, pattern)],
		);
	}
	return dirs.filter((dir) => {
		try {
			return statSync(join(root, dir)).isDirectory();
		} catch {
			return false;
		}
	});
}

export function listPackageDirs(
	root: string = REPO_ROOT,
	globs: readonly string[] = readWorkspaceGlobs(root),
): string[] {
	const dirs = new Set<string>();
	for (const glob of globs) {
		for (const dir of expandWorkspaceGlob(glob, root)) {
			if (!isWorkspaceSlot(dir, globs)) continue;
			if (existsSync(join(root, dir, "package.json"))) dirs.add(dir);
		}
	}
	return [...dirs].sort();
}

type PackageManifest = {
	readonly name?: string;
	readonly scripts?: Record<string, string>;
	readonly dependencies?: unknown;
	readonly devDependencies?: unknown;
	readonly peerDependencies?: unknown;
	readonly optionalDependencies?: unknown;
};

const tagOf = Object.prototype.toString;

function isRecord<T>(value: T): value is T & PackageManifest {
	return tagOf.call(value) === "[object Object]";
}

function namedManifest(dir: string, root: string) {
	const manifest: unknown = JSON.parse(
		readFileSync(join(root, dir, "package.json"), "utf8"),
	);
	if (!isRecord(manifest)) return undefined;
	const name = manifest.name;
	if (tagOf.call(name) !== "[object String]" || !name) return undefined;
	return { name, manifest };
}

export function readWorkspaceInventory(root: string = REPO_ROOT) {
	const globs = parseWorkspaceGlobs(
		readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
	);
	return listPackageDirs(root, globs).flatMap((dir) => {
		const entry = namedManifest(dir, root);
		if (!entry) return [];
		const { name, manifest } = entry;
		const dependencies = [
			manifest.dependencies,
			manifest.devDependencies,
			manifest.peerDependencies,
			manifest.optionalDependencies,
		].flatMap((block) => (isRecord(block) ? Object.keys(block) : []));
		return [{ name, dir, dependencies, scripts: manifest.scripts ?? {} }];
	});
}

export function packageNameOf(
	dir: string,
	root: string = REPO_ROOT,
): string | undefined {
	try {
		return namedManifest(dir, root)?.name;
	} catch {
		return undefined;
	}
}

export function packageDirsByName(
	root: string = REPO_ROOT,
	globs: readonly string[] = readWorkspaceGlobs(root),
): Map<string, string | undefined> {
	const dirs = new Map<string, string | undefined>();
	for (const dir of listPackageDirs(root, globs)) {
		const name = packageNameOf(dir, root);
		if (name === undefined) continue;
		dirs.set(name, dirs.has(name) ? undefined : dir);
	}
	return dirs;
}

export function packageDirForName(
	name: string,
	root: string = REPO_ROOT,
): string | undefined {
	return packageDirsByName(root).get(name);
}
