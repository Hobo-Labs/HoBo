import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { GIT_OUTPUT_MAX_BUFFER } from "../lib/git-output.ts";
import { readMergeHeads } from "../lib/staged-merge-files.mts";
import {
	packageDirFor,
	parseWorkspaceGlobs,
} from "../lib/workspace-packages.mts";

const config = "pnpm-workspace.yaml";

export function checkPrScope(
	staged: boolean,
	base?: string,
	cwd = process.cwd(),
	head = "HEAD",
	trunk?: string,
): string | undefined {
	function git(...args: string[]) {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			maxBuffer: GIT_OUTPUT_MAX_BUFFER,
			stdio: "pipe",
		});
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
	if (staged) {
		let stagedPaths = pathsFrom();
		for (const parent of parents) {
			const relativeToParent = new Set(pathsFrom(parent));
			stagedPaths = stagedPaths.filter((path) => relativeToParent.has(path));
		}
		diffs.push({ scope: "Staged", from: "HEAD", paths: stagedPaths });
	}
	if (base !== undefined) {
		const from = git("merge-base", "--", base, head, ...parents).trim();
		const paths = staged ? pathsFrom(from) : pathsFrom(from, head);
		const fromTrunk =
			trunk === undefined ? undefined : new Set(pathsFrom(trunk, head));
		diffs.push({
			scope: "PR",
			from,
			paths: fromTrunk ? paths.filter((path) => fromTrunk.has(path)) : paths,
		});
	}
	if (diffs.every(({ paths }) => paths.length < 2)) return;

	const tracked = new Set(
		(staged
			? git("ls-files", "--cached", "-z", "--", config, "*/package.json")
			: git("ls-tree", "-r", "--name-only", "-z", head)
		).split("\0"),
	);
	const globs = tracked.has(config)
		? parseWorkspaceGlobs(git("show", `${staged ? "" : head}:${config}`))
		: [];
	if (tracked.has(config) && !globs.length)
		throw new Error(`Cannot read packages from ${config}`);
	for (const { scope, from, paths } of diffs) {
		if (paths.length < 2) continue;
		const previous =
			paths.includes(config) && git("ls-tree", from, "--", config)
				? parseWorkspaceGlobs(git("show", `${from}:${config}`))
				: undefined;
		const changed = new Set(paths);
		const exists = (path: string) => tracked.has(path) || changed.has(path);
		const packages = new Map<string, number>();
		for (const path of paths) {
			const dir =
				packageDirFor(path, { globs, exists }) ??
				(previous && packageDirFor(path, { globs: previous, exists }));
			if (dir) packages.set(dir, (packages.get(dir) ?? 0) + 1);
		}
		if (packages.size > 1)
			return [
				`${scope} changes span ${packages.size} workspace packages.`,
				...[...packages].map(
					([dir, count]) =>
						`  ${dir} (${count} changed path${count === 1 ? "" : "s"})`,
				),
				"Split the work into small PRs by package. For vertical features use gh stack, dependencies first. Separate commits in one PR still count together.",
				"Check each layer against its immediate parent (HOBO_ARCHITECTURE_BASE=<parent> for the hook). See CONTRIBUTING.md.",
			].join("\n");
	}
}

export function checkStackScope(
	base: string,
	layers: readonly string[],
	cwd = process.cwd(),
): string | undefined {
	const heads = [...layers, "HEAD"];
	let from = base;
	for (const [index, head] of heads.entries()) {
		const error = checkPrScope(false, from, cwd, head, base);
		if (error)
			return `Stack layer ${index + 1} of ${heads.length} (${head}): ${error}`;
		from = head;
	}
}

export function lintPrScope(
	staged: boolean,
	base?: string,
	stackLayers: readonly string[] = [],
): number {
	try {
		const error =
			!staged && base !== undefined && stackLayers.length > 0
				? checkStackScope(base, stackLayers)
				: checkPrScope(staged, base);
		if (error) {
			console.error(`fail  lint:pr-scope — ${error}`);
			return 1;
		}
		console.log(
			stackLayers.length > 0
				? `ok  lint:pr-scope — each of ${stackLayers.length + 1} stack layers changes at most one workspace package.`
				: "ok  lint:pr-scope — at most one workspace package changed.",
		);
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
