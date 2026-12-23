import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { GIT_OUTPUT_MAX_BUFFER } from "../lib/git-output.ts";
import { readMergeHeads } from "../lib/staged-merge-files.mts";
import {
	packageDirFor,
	parseWorkspaceGlobs,
} from "../lib/workspace-packages.mts";

const config = "pnpm-workspace.yaml";

const DEPENDENCY_FIELDS = new Set([
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
]);

const MANIFEST_SCHEMA = z.record(z.string(), z.unknown());

function withoutDependencyPins(
	manifest: z.infer<typeof MANIFEST_SCHEMA>,
): string {
	return JSON.stringify(
		Object.fromEntries(
			Object.entries(manifest).filter(([key]) => !DEPENDENCY_FIELDS.has(key)),
		),
	);
}

export function checkPrScope(
	staged: boolean,
	base?: string,
	cwd = process.cwd(),
): string | undefined {
	function git(...args: string[]) {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			maxBuffer: GIT_OUTPUT_MAX_BUFFER,
			stdio: "pipe",
		});
	}

	const pinOnly = new Map<string, boolean>();
	function isDependencyPinOnly(from: string, path: string): boolean {
		if (path !== "package.json" && !path.endsWith("/package.json"))
			return false;
		const key = `${from}\0${path}`;
		const cached = pinOnly.get(key);
		if (cached !== undefined) return cached;
		let exempt = false;
		try {
			const before = withoutDependencyPins(
				MANIFEST_SCHEMA.parse(JSON.parse(git("show", `${from}:${path}`))),
			);
			const after = withoutDependencyPins(
				MANIFEST_SCHEMA.parse(
					JSON.parse(git("show", staged ? `:${path}` : `HEAD:${path}`)),
				),
			);
			exempt = before === after;
		} catch {
			exempt = false;
		}
		pinOnly.set(key, exempt);
		return exempt;
	}
	function scopePaths(from: string, paths: readonly string[]) {
		return paths.filter((path) => !isDependencyPinOnly(from, path));
	}

	const parents = staged ? readMergeHeads(cwd) : [];
	const diffs: { scope: string; from: string; paths: string[] }[] = [];
	function pathsFrom(...refs: string[]) {
		return git(
			"diff",
			"--no-renames",
			"--name-only",
			"-z",
			...(staged ? ["--cached"] : []),
			...refs,
			"--",
		)
			.split("\0")
			.filter(Boolean);
	}
	function automaticMerge(first: string, second: string) {
		const result = spawnSync(
			"git",
			[
				"merge-tree",
				"--write-tree",
				"--no-messages",
				"--end-of-options",
				first,
				second,
			],
			{ cwd, encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BUFFER },
		);
		if (result.status !== 0 && result.status !== 1)
			throw new Error(`git merge-tree failed: ${result.stderr}`);
		return result.stdout.split("\n")[0] ?? "";
	}
	let resolution: string[] = [];
	if (staged) {
		const [only, ...more] = parents;
		let stagedPaths =
			only && !more.length
				? pathsFrom(automaticMerge("HEAD", only))
				: pathsFrom();
		for (const parent of only && !more.length ? [] : parents) {
			const relativeToParent = new Set(pathsFrom(parent));
			stagedPaths = stagedPaths.filter((path) => relativeToParent.has(path));
		}
		resolution = stagedPaths;
		diffs.push({ scope: "Staged", from: "HEAD", paths: stagedPaths });
	}
	if (base !== undefined) {
		const from = git("merge-base", "--", base, "HEAD", ...parents).trim();
		diffs.push({
			scope: "PR",
			from,
			paths: staged ? pathsFrom(from) : pathsFrom(from, "HEAD"),
		});
	}
	if (diffs.every(({ paths }) => paths.length < 2)) return;

	const tracked = new Set(
		(staged
			? git("ls-files", "--cached", "-z", "--", config, "*/package.json")
			: git("ls-tree", "-r", "--name-only", "-z", "HEAD")
		).split("\0"),
	);
	const globs = tracked.has(config)
		? parseWorkspaceGlobs(git("show", `${staged ? "" : "HEAD"}:${config}`))
		: [];
	if (tracked.has(config) && !globs.length)
		throw new Error(`Cannot read packages from ${config}`);
	function packagesOf(from: string, paths: readonly string[]) {
		const previous =
			paths.includes(config) && git("ls-tree", from, "--", config)
				? parseWorkspaceGlobs(git("show", `${from}:${config}`))
				: undefined;
		const changed = new Set(paths);
		const exists = (path: string) => tracked.has(path) || changed.has(path);
		const packages = new Map<string, string[]>();
		for (const path of paths) {
			const dir =
				packageDirFor(path, { globs, exists }) ??
				(previous && packageDirFor(path, { globs: previous, exists }));
			if (dir) packages.set(dir, [...(packages.get(dir) ?? []), path]);
		}
		return packages;
	}
	function conflicted(first: string, second: string) {
		const result = spawnSync(
			"git",
			[
				"merge-tree",
				"--write-tree",
				"--name-only",
				"--no-messages",
				"--end-of-options",
				first,
				second,
			],
			{ cwd, encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BUFFER },
		);
		if (result.status !== 0 && result.status !== 1)
			throw new Error(`git merge-tree failed: ${result.stderr}`);
		return result.stdout.split("\n").slice(1).filter(Boolean);
	}
	function splitConflicts(
		paths: readonly string[],
		ours: string,
		theirs: string,
	) {
		const dirs = new Set(packagesOf(ours, conflicted(ours, theirs)).keys());
		const layers: Layer[] = [];
		const rest = new Set(paths);
		for (const [dir, group] of packagesOf(ours, paths)) {
			if (!dirs.has(dir)) continue;
			layers.push({ tip: theirs, from: ours, paths: new Set(group) });
			for (const path of group) rest.delete(path);
		}
		return [layers, [...rest]] as const;
	}
	function isAncestor(commit: string, refs: readonly string[]) {
		return refs.some(
			(ref) =>
				spawnSync(
					"git",
					["merge-base", "--is-ancestor", "--end-of-options", commit, ref],
					{
						cwd,
						stdio: "ignore",
					},
				).status === 0,
		);
	}
	function commitPaths(commit: string, parents: readonly string[]) {
		const [first, second, ...more] = parents;
		if (first && second && !more.length)
			return git(
				"diff",
				"--no-renames",
				"--name-only",
				"-z",
				automaticMerge(first, second),
				commit,
				"--",
			)
				.split("\0")
				.filter(Boolean);
		const merge = parents.length > 1;
		return git(
			"diff-tree",
			"-r",
			"--no-commit-id",
			"--name-only",
			"-z",
			...(merge ? ["--cc"] : ["--no-renames"]),
			commit,
		)
			.split("\0")
			.filter(Boolean);
	}
	function isSquashedLayer(commit: string) {
		const [email = "", subject = ""] = git(
			"log",
			"-1",
			"--format=%ce%x00%s",
			commit,
		)
			.trim()
			.split("\0");
		return email === "noreply@github.com" && /\(#\d+\)$/u.test(subject);
	}
	function splitShared(paths: readonly string[], ours: string, theirs: string) {
		const start = git("merge-base", ours, theirs).trim();
		const both = new Set(namesBetween(start, ours));
		const changed = new Set(
			namesBetween(start, theirs).filter((path) => both.has(path)),
		);
		return [
			new Set(paths.filter((path) => changed.has(path))),
			paths.filter((path) => !changed.has(path)),
		] as const;
	}
	function namesBetween(from: string, to: string) {
		return git("diff", "--no-renames", "--name-only", "-z", from, to, "--")
			.split("\0")
			.filter(Boolean);
	}
	type Layer = { tip: string; from: string; paths: Set<string> };
	function landedOnBase(commit: string) {
		if (base === undefined) return false;
		const [mark] = git("cherry", base, commit, `${commit}^`).split(" ");
		return mark === "-";
	}
	function foldedLayers(tip: string, floor: readonly string[]): Layer[] {
		const layers: Layer[] = [];
		const own = { tip, from: floor[0] ?? tip, paths: new Set<string>() };
		layers.push(own);
		const history = git(
			"rev-list",
			"--first-parent",
			"--parents",
			tip,
			"--not",
			...floor,
		)
			.trim()
			.split("\n")
			.filter(Boolean);
		const lower: string[] = [];
		let folded = false;
		const holdsFold = (lines: readonly string[]) =>
			lines.some((line) => {
				const [, first = "", ...others] = line.split(" ");
				return others.some(
					(other) =>
						!isAncestor(other, [...floor, first]) && isAncestor(first, [other]),
				);
			});
		for (const [index, line] of history.entries()) {
			const [commit = "", first = "", ...others] = line.split(" ");
			if (lower.length && isAncestor(commit, lower)) break;
			if (!others.length && landedOnBase(commit)) continue;
			const [incoming] = others;
			const [resolved, paths] =
				incoming && others.length === 1
					? splitConflicts(
							commitPaths(commit, [first, incoming]),
							first,
							incoming,
						)
					: [[], commitPaths(commit, [first, ...others])];
			layers.push(...resolved);
			if (!others.length && isSquashedLayer(commit)) {
				layers.push({ tip: commit, from: first, paths: new Set(paths) });
				continue;
			}
			if (incoming && isAncestor(incoming, floor.slice(0, 1))) {
				const [shared, rest] = splitShared(paths, first, incoming);
				if (shared.size)
					layers.push({ tip: commit, from: first, paths: shared });
				for (const path of rest) own.paths.add(path);
				continue;
			}
			const laterPaths = [...own.paths];
			for (const path of paths) own.paths.add(path);
			for (const other of others) {
				const counted = isAncestor(other, [...floor, first]);
				if (!counted && isAncestor(first, [other])) {
					folded = true;
					const below = isAncestor(first, floor) ? floor : [...floor, first];
					layers.push(...foldedLayers(other, below));
				} else if (
					(counted || !folded) &&
					floor.length > 1 &&
					!isAncestor(other, floor.slice(0, 1)) &&
					!holdsFold(history.slice(index + 1))
				) {
					own.paths = new Set(
						folded
							? [...laterPaths, ...namesBetween(other, commit)]
							: namesBetween(other, tip),
					);
					return counted ? layers : [...layers, ...foldedLayers(other, floor)];
				} else if (!counted && !isAncestor(other, lower)) {
					layers.push(...foldedLayers(other, floor));
					lower.push(other);
				}
			}
		}
		return layers;
	}
	const [incoming, ...more] = parents;
	const [resolved, unresolved] =
		incoming && !more.length
			? splitConflicts(resolution, "HEAD", incoming)
			: [[], resolution];
	for (const diff of diffs) {
		const { scope, from } = diff;
		const paths = scopePaths(
			from,
			scope === "Staged" ? unresolved : diff.paths,
		);
		if (paths.length < 2) continue;
		const packages = packagesOf(from, paths);
		if (packages.size > 1 && scope === "PR" && base !== undefined) {
			const layers = foldedLayers("HEAD", [base]);
			for (const parent of parents)
				if (!isAncestor(parent, [base, "HEAD"]))
					layers.push(...foldedLayers(parent, [base, "HEAD"]));
			layers.push(...resolved);
			if (incoming && !more.length && isAncestor(incoming, [base])) {
				const [shared, rest] = splitShared(unresolved, "HEAD", incoming);
				if (shared.size)
					layers.push({ tip: incoming, from: "HEAD", paths: shared });
				for (const path of rest) layers[0]?.paths.add(path);
			} else for (const path of unresolved) layers[0]?.paths.add(path);
			const changedByPr = new Set(scopePaths(from, diff.paths));
			const mixed = layers
				.map((layer) => ({
					tip: layer.tip,
					packages: packagesOf(
						from,
						scopePaths(
							from,
							[...layer.paths].filter((path) => changedByPr.has(path)),
						),
					),
				}))
				.find((layer) => layer.packages.size > 1);
			if (layers.length > 1 && !mixed) continue;
			if (layers.length > 1 && mixed)
				return [
					`Folded layer ${mixed.tip.slice(0, 12)} changes span ${mixed.packages.size} workspace packages.`,
					...[...mixed.packages].map(
						([dir, { length: count }]) =>
							`  ${dir} (${count} changed path${count === 1 ? "" : "s"})`,
					),
					"Each folded layer of a stack must change at most one workspace package.",
				].join("\n");
		}
		if (packages.size > 1)
			return [
				`${scope} changes span ${packages.size} workspace packages.`,
				...[...packages].map(
					([dir, { length: count }]) =>
						`  ${dir} (${count} changed path${count === 1 ? "" : "s"})`,
				),
				"Split the work into small PRs by package. For vertical features use gh stack, dependencies first. Separate commits in one PR still count together.",
				"Check each layer against its immediate parent (HOBO_ARCHITECTURE_BASE=<parent> for the hook). See CONTRIBUTING.md.",
			].join("\n");
	}
}

export function lintPrScope(staged: boolean, base?: string): number {
	try {
		const error = checkPrScope(staged, base);
		if (error) {
			console.error(`fail  lint:pr-scope — ${error}`);
			return 1;
		}
		console.log("ok  lint:pr-scope — at most one workspace package changed.");
		return 0;
	} catch (error) {
		console.error(
			`fail  lint:pr-scope — could not check ${base ?? "the index"}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 2;
	}
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	const staged = process.argv.includes("--staged");
	const base = process.argv
		.find((arg) => arg.startsWith("--base="))
		?.slice("--base=".length);
	process.exit(lintPrScope(staged, base ?? (staged ? undefined : "HEAD~1")));
}
