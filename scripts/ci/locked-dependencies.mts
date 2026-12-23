import { execFileSync } from "node:child_process";

import { uniqueEntries } from "../lib/input-schemas.mts";
import {
	type Importer,
	type Lockfile,
	parseLockfile,
} from "../lib/pnpm-lockfile.mts";
import type { LockedChange, ReadRootFile } from "./affected-lanes.mts";

const RECORDED_IN_RESOLUTIONS: ReadonlySet<string> = new Set([
	"overrides",
	"packageExtensions",
	"packageExtensionsChecksum",
	"patchedDependencies",
]);
const REFUSED_BUILD = /^ {2}\S.*: false$/u;

function topLevelBlocks(text: string): ReadonlyMap<string, string> {
	const blocks = new Map<string, string[]>();
	let block: string[] | undefined;
	for (const line of text.split("\n")) {
		if (line.trim() === "" || line.startsWith("#")) continue;
		if (/^\S/u.test(line)) {
			const key = line.replace(/:.*$/u, "");
			if (blocks.has(key)) throw new Error(`Repeated setting ${key}`);
			block = [];
			blocks.set(key, block);
		}
		if (!block) throw new Error(`Unexpected setting line ${line}`);
		block.push(line);
	}
	return new Map([...blocks].map(([key, lines]) => [key, lines.join("\n")]));
}

function onlyRefusesBuilds(before = "", after = ""): boolean {
	const known = new Set(before.split("\n"));
	const kept = new Set(after.split("\n"));
	return (
		[...known].every((line) => line === "" || kept.has(line)) &&
		[...kept].every(
			(line) =>
				known.has(line) || line === "allowBuilds:" || REFUSED_BUILD.test(line),
		)
	);
}

function changedSettings(before: string, after: string): readonly string[] {
	const base = topLevelBlocks(before);
	const head = topLevelBlocks(after);
	return [...new Set([...base.keys(), ...head.keys()])].filter(
		(key) =>
			base.get(key) !== head.get(key) && !RECORDED_IN_RESOLUTIONS.has(key),
	);
}

export function onlyLockedSettingsChanged(
	before: string,
	after: string,
): boolean {
	return changedSettings(before, after).every(
		(key) =>
			key === "allowBuilds" &&
			onlyRefusesBuilds(
				topLevelBlocks(before).get(key),
				topLevelBlocks(after).get(key),
			),
	);
}

function resolvedFrom(
	lock: Lockfile,
	roots: Importer["deps"],
): readonly (readonly [string, string | undefined, string | undefined])[] {
	const seen = new Set<string>();
	const queue = [...roots];
	for (let dep = queue.pop(); dep; dep = queue.pop()) {
		const [name, version] = dep;
		if (version.startsWith("link:")) continue;
		const direct = `${name}@${version}`;
		const key = lock.snapshots.has(direct) ? direct : version;
		if (seen.has(key)) continue;
		seen.add(key);
		const snapshot = lock.snapshots.get(key);
		if (!snapshot) throw new Error(`Missing lockfile snapshot ${key}`);
		queue.push(...snapshot.deps);
	}
	return [...seen]
		.sort()
		.map((key) => [
			key,
			lock.snapshots.get(key)?.block,
			lock.packages.get(key.replace(/\(.*$/u, "")),
		]);
}

function resolvedDependencies(lock: Lockfile, dir: string): string | undefined {
	const importer = lock.importers.get(dir);
	return (
		importer &&
		JSON.stringify([importer.block, resolvedFrom(lock, importer.deps)])
	);
}

function parsePair(
	before: string,
	after: string,
): readonly [Lockfile, Lockfile] {
	const base = parseLockfile(before);
	const head = parseLockfile(after);
	if (!base.importers.size || !head.importers.size)
		throw new Error("The lockfile lists no importers");
	return [base, head];
}

function importersThatDiffer(base: Lockfile, head: Lockfile): Set<string> {
	const dirs = new Set([...base.importers.keys(), ...head.importers.keys()]);
	if (changedSettings(base.settings, head.settings).length > 0) return dirs;
	return new Set(
		[...dirs].filter(
			(dir) =>
				resolvedDependencies(base, dir) !== resolvedDependencies(head, dir),
		),
	);
}

export function changedImporters(before: string, after: string): Set<string> {
	return importersThatDiffer(...parsePair(before, after));
}

function changedPackages(
	base: Lockfile,
	head: Lockfile,
	dir: string,
): readonly string[] | undefined {
	const before = base.importers.get(dir);
	const after = head.importers.get(dir);
	if (!before || !after) return undefined;
	if (before.links.join("\n") !== after.links.join("\n")) return undefined;
	const versions = (importer: Importer) =>
		uniqueEntries(
			importer.deps,
			([name]) => name,
			(a, b) => a[1] === b[1],
		);
	const old = versions(before);
	const current = versions(after);
	const resolved = (
		lock: Lockfile,
		dep: Importer["deps"][number] | undefined,
	) => dep && JSON.stringify([dep, resolvedFrom(lock, [dep])]);
	return [...new Set([...old.keys(), ...current.keys()])].filter(
		(name) =>
			resolved(base, old.get(name)) !== resolved(head, current.get(name)),
	);
}

function hasCommand(lock: Lockfile, dir: string, name: string): boolean {
	const version = lock.importers
		.get(dir)
		?.deps.find(([dep]) => dep === name)?.[1]
		.replace(/\(.*$/u, "");
	return (
		version !== undefined &&
		/^ {4}hasBin: true$/mu.test(
			lock.packages.get(`${name}@${version}`) ??
				lock.packages.get(version) ??
				"",
		)
	);
}

export type FilesNaming = (
	names: readonly string[],
) => ReadonlyMap<string, readonly string[]>;

export type LockedInputs = Readonly<{
	lockfile: readonly [before: string, after: string];
	workspace: readonly [before: string, after: string];
	filesNaming: FilesNaming;
	submodules: readonly string[];
}>;

function submoduleUsers(
	head: Lockfile,
	changed: ReadonlySet<string>,
	submodules: readonly string[],
): ReadonlySet<string> {
	const unsearchable = (dir: string) =>
		submodules.some((root) => dir === root || dir.startsWith(`${root}/`));
	const reached = new Set([...changed].filter(unsearchable));
	for (const dir of reached) {
		if (!unsearchable(dir)) continue;
		for (const [user, importer] of head.importers)
			if (importer.links.includes(dir)) reached.add(user);
	}
	return reached;
}

export function lockedChange({
	lockfile,
	workspace,
	filesNaming,
	submodules,
}: LockedInputs): LockedChange | undefined {
	if (!onlyLockedSettingsChanged(...workspace)) return undefined;
	const [base, head] = parsePair(...lockfile);
	if (changedSettings(base.settings, head.settings).length > 0)
		return undefined;
	const importers = importersThatDiffer(base, head);
	const packages = new Set(
		[...importers].filter((dir) => dir !== "." && head.importers.has(dir)),
	);
	const changed = new Map(
		[...importers].map((dir) => [dir, changedPackages(base, head, dir)]),
	);
	const naming = filesNaming([
		...new Set([...changed.values()].flatMap((names) => names ?? [])),
	]);
	const runsCommand = (dir: string, name: string) =>
		hasCommand(base, dir, name) || hasCommand(head, dir, name);
	const manifests = new Set(submoduleUsers(head, packages, submodules));
	if (manifests.has(".")) return undefined;
	for (const dir of manifests) packages.add(dir);
	const files = new Set<string>();
	for (const dir of packages) {
		if (manifests.has(dir)) continue;
		const names = changed.get(dir);
		if (
			!names?.length ||
			names.some((name) => runsCommand(dir, name) || !naming.get(name)?.length)
		) {
			manifests.add(dir);
			continue;
		}
		for (const name of names) {
			const users = naming.get(name) ?? [];
			const own = users.filter((path) => path.startsWith(`${dir}/`));
			for (const path of own.length > 0 ? own : users) files.add(path);
		}
	}
	if (importers.has(".")) {
		const names = changed.get(".");
		if (
			!names ||
			names.some((name) => runsCommand(".", name) || !naming.get(name)?.length)
		)
			return undefined;
		for (const path of names.flatMap((name) => naming.get(name) ?? [])) {
			files.add(path);
			const owner = [...head.importers.keys()].find((dir) =>
				path.startsWith(`${dir}/`),
			);
			if (owner) packages.add(owner);
		}
	}
	return {
		packages: [...packages].sort(),
		manifests,
		files: [...files].sort(),
	};
}

const NOT_AN_IMPORTER = [
	":(exclude)*.md",
	":(exclude)*package.json",
	":(exclude)docs",
	":(exclude)patches",
	":(exclude)pnpm-lock.yaml",
	":(exclude)pnpm-workspace.yaml",
];

const COMPUTED_NAME = "/${";

export function filesQuoting(
	git: (...args: string[]) => string,
	names: readonly string[],
	tree: string,
): ReadonlyMap<string, readonly string[]> {
	const scopes = names.flatMap((name) =>
		name.startsWith("@") ? [name.slice(0, name.indexOf("/"))] : [],
	);
	const literal = (text: string) =>
		text.replace(/[.+*?()[\]{}|^$\\]/gu, "\\$&");
	const patterns = [
		...names.map((name) => `["'\`]${literal(name)}["'\`/]`),
		...[...new Set(scopes)].map(
			(scope) => `["'\`]${literal(scope + COMPUTED_NAME)}`,
		),
	].flatMap((pattern) => ["-e", pattern]);
	const found = new Map<string, Set<string>>();
	for (const name of names) found.set(name, new Set());
	if (names.length === 0) return new Map();
	const matches = git(
		"grep",
		"-ozE",
		...patterns,
		tree,
		"--",
		".",
		...NOT_AN_IMPORTER,
	).split("\n");
	for (const line of matches) {
		const [entry, match] = line.split("\0");
		if (!entry || !match) continue;
		const path = entry.slice(tree.length + 1);
		const computed = match.endsWith(COMPUTED_NAME)
			? match.slice(1, -COMPUTED_NAME.length)
			: undefined;
		if (computed === undefined) found.get(match.slice(1, -1))?.add(path);
		else
			for (const [name, files] of found)
				if (name.startsWith(`${computed}/`)) files.add(path);
	}
	return new Map([...found].map(([name, files]) => [name, [...files].sort()]));
}

const localGit = (...args: string[]) =>
	execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });

export function submodulesAt(
	git: (...args: string[]) => string,
	tree: string,
): readonly string[] {
	return git("ls-tree", "-rz", tree)
		.split("\0")
		.filter((entry) => entry.startsWith("160000 "))
		.map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

export function withDependencyScope(
	read: ReadRootFile,
	filesNaming: FilesNaming = (names) => filesQuoting(localGit, names, "HEAD"),
	submodules: () => readonly string[] = () => submodulesAt(localGit, "HEAD"),
): ReadRootFile {
	const compare = (): LockedChange | undefined => {
		const lockBefore = read("pnpm-lock.yaml", "base");
		const lockAfter = read("pnpm-lock.yaml", "head");
		const workspaceBefore = read("pnpm-workspace.yaml", "base");
		const workspaceAfter = read("pnpm-workspace.yaml", "head");
		if (
			lockBefore === undefined ||
			lockAfter === undefined ||
			workspaceBefore === undefined ||
			workspaceAfter === undefined
		)
			return undefined;
		try {
			return lockedChange({
				lockfile: [lockBefore, lockAfter],
				workspace: [workspaceBefore, workspaceAfter],
				filesNaming,
				submodules: submodules(),
			});
		} catch {
			return undefined;
		}
	};
	let known: Readonly<{ change: LockedChange | undefined }> | undefined;
	return Object.assign(
		(...[path, side]: Parameters<ReadRootFile>) => read(path, side),
		{
			...(read.undeclaredUsers && { undeclaredUsers: read.undeclaredUsers }),
			lockedChange: () => {
				known ??= { change: compare() };
				return known.change;
			},
		},
	);
}
