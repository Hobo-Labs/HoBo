#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
	listPackageDirs,
	packageDirFor,
	packageDirsByName,
	REPO_ROOT,
	readWorkspaceGlobs,
} from "../lib/workspace-packages.mts";
import {
	affectedLanes,
	mainGateScope,
	type ReadRootFile,
	type RootConfigPath,
} from "./affected-lanes.mts";
import { asObject, parseJson } from "./runner-routing.mts";

export const MAX_TESTED_BASE_DRIFT = 30;
export const COMPARE_FILE_LIMIT = 300;
export const ROOT_NODE = "//";
export const ROOT_CONFIG_PATHS: readonly RootConfigPath[] = [
	"package.json",
	"turbo.json",
	"mise.toml",
	"mise.lock",
];

export const SHARED_INPUTS: readonly RegExp[] = [
	/^pnpm-lock\.yaml$/u,
	/^package\.json$/u,
	/^pnpm-workspace\.yaml$/u,
	/^\.pnpmfile\.c?js$/u,
	/^turbo\.json$/u,
	/^tsconfig[^/]*\.json$/u,
	/^biome\.jsonc?$/u,
	/^\.npmrc$/u,
	/^\.node-version$/u,
	/^mise\.(?:toml|lock)$/u,
	/^patches\//u,
	/^vendor\//u,
	/^external\//u,
	/^\.gitmodules$/u,
	/^tools\/pins\//u,
	/^\.github\/.*(?<!\.md)$/u,
	/^\.hobo\//u,
];

export const BASE_WIDE_INPUTS: readonly RegExp[] = [
	/^\.pnpmfile\.c?js$/u,
	/^patches\//u,
	/^external\//u,
	/^\.gitmodules$/u,
	/^tools\/pins\//u,
];

const INERT_OUTSIDE_PACKAGES: readonly RegExp[] = [
	/^docs\//u,
	/\.md$/u,
	/^LICENSE[^/]*$/u,
];

const SCOPED_ROOT_FILES: readonly RegExp[] = [
	/^pnpm-lock\.yaml$/u,
	/^package\.json$/u,
	/^turbo\.json$/u,
	/^mise\.(?:toml|lock)$/u,
	/^\.github\//u,
];

const DEPENDENCY_FIELDS = [
	"dependencies",
	"devDependencies",
	"peerDependencies",
	"optionalDependencies",
] as const;

export type ChangedFiles = Readonly<{
	paths: readonly string[];
	complete: boolean;
}>;

export type WorkspaceGraph = Readonly<{
	exists: (path: string) => boolean;
	packageOf: (path: string) => string | undefined;
	dependents: (dir: string) => readonly string[];
}>;

export type MergeGroupFacts = Readonly<{
	group: ChangedFiles;
	drift: ChangedFiles;
	driftCommits: number;
	graph: WorkspaceGraph;
	driftRootFile?: ReadRootFile | undefined;
}>;

export type FullRunRule =
	| "no-evidence"
	| "incomplete-diff"
	| "tested-base-drift"
	| "shared-input"
	| "workspace-wide-group"
	| "workspace-wide-drift"
	| "dependency-overlap";

export type MergeGroupPath =
	| Readonly<{ path: "fast"; reason: string }>
	| Readonly<{ path: "full"; rule: FullRunRule; reason: string }>;

export function fullRun(rule: FullRunRule, reason: string): MergeGroupPath {
	return { path: "full", rule, reason };
}

function normalised(paths: readonly string[]): string[] {
	return [
		...new Set(paths.map((path) => path.trim()).filter((path) => path)),
	].sort();
}

function listed(nodes: readonly string[]): string {
	const shown = nodes.slice(0, 5).join(", ");
	return nodes.length > 5 ? `${shown} and ${nodes.length - 5} more` : shown;
}

export function reachDependents(
	seeds: Iterable<string>,
	dependents: (node: string) => readonly string[],
): ReadonlySet<string> {
	const reach = new Set(seeds);
	for (const node of reach)
		for (const dependent of dependents(node)) reach.add(dependent);
	return reach;
}

function reached(
	paths: readonly string[],
	graph: WorkspaceGraph,
	laneDirs: readonly string[],
): ReadonlySet<string> {
	const seeds = new Set(laneDirs);
	for (const path of paths) {
		const dir = graph.packageOf(path);
		if (dir !== undefined) seeds.add(dir);
		else if (!INERT_OUTSIDE_PACKAGES.some((pattern) => pattern.test(path)))
			seeds.add(ROOT_NODE);
	}
	return reachDependents(seeds, (node) =>
		node === ROOT_NODE ? [] : graph.dependents(node),
	);
}

function laneDirs(lanes: ReturnType<typeof affectedLanes>): readonly string[] {
	return lanes.mode === "filtered"
		? lanes.filters.map((filter) => filter.replace(/^--filter=\.\//u, ""))
		: [];
}

function changesRootCode(
	paths: readonly string[],
	graph: WorkspaceGraph,
): boolean {
	return paths.some(
		(path) =>
			graph.packageOf(path) === undefined &&
			!INERT_OUTSIDE_PACKAGES.some((pattern) => pattern.test(path)) &&
			!SCOPED_ROOT_FILES.some((pattern) => pattern.test(path)),
	);
}

function reachesPackage(reach: ReadonlySet<string>): boolean {
	return [...reach].some((node) => node !== ROOT_NODE);
}

export function classifyMergeGroup(facts: MergeGroupFacts): MergeGroupPath {
	if (!facts.group.complete || !facts.drift.complete)
		return fullRun(
			"incomplete-diff",
			`a diff lists ${COMPARE_FILE_LIMIT} or more files, so it may be cut short`,
		);
	if (!Number.isSafeInteger(facts.driftCommits) || facts.driftCommits < 0)
		return fullRun(
			"tested-base-drift",
			"the distance from the tested base to the merge group's base is unknown",
		);
	if (facts.driftCommits > MAX_TESTED_BASE_DRIFT)
		return fullRun(
			"tested-base-drift",
			`the pull request was tested ${facts.driftCommits} commits behind the merge group's base (limit ${MAX_TESTED_BASE_DRIFT})`,
		);
	const group = normalised(facts.group.paths);
	const shared = group.find((path) =>
		SHARED_INPUTS.some((pattern) => pattern.test(path)),
	);
	if (shared !== undefined)
		return fullRun("shared-input", `the group changes ${shared}`);
	const groupLanes = affectedLanes(group, facts.graph.exists);
	if (groupLanes.mode === "all")
		return fullRun(
			"workspace-wide-group",
			`the group's change is workspace-wide: ${groupLanes.reason}`,
		);
	const drift = normalised(facts.drift.paths);
	const changedManifest = group.find((path) => path.endsWith("/package.json"));
	if (changedManifest !== undefined && drift.length > 0)
		return fullRun(
			"dependency-overlap",
			`the group changes ${changedManifest}, so its dependency edges may be new since the tested base`,
		);
	if (drift.length === 0)
		return {
			path: "fast",
			reason:
				"nothing changed between the tested base and the merge group's base",
		};
	const wide = drift.find((path) =>
		BASE_WIDE_INPUTS.some((pattern) => pattern.test(path)),
	);
	if (wide !== undefined)
		return fullRun(
			"workspace-wide-drift",
			`main changed ${wide} since the tested base`,
		);
	const scope = mainGateScope(drift, facts.graph.exists, facts.driftRootFile);
	if (scope.mode === "repo-wide")
		return fullRun(
			"workspace-wide-drift",
			`main changed a workspace-wide input since the tested base: ${scope.reason}`,
		);
	const groupReach = reached(group, facts.graph, laneDirs(groupLanes));
	const driftReach = reached(
		drift,
		facts.graph,
		laneDirs(
			affectedLanes(drift, facts.graph.exists, undefined, facts.driftRootFile),
		),
	);
	if (
		(changesRootCode(group, facts.graph) && reachesPackage(driftReach)) ||
		(changesRootCode(drift, facts.graph) && reachesPackage(groupReach))
	)
		return fullRun(
			"dependency-overlap",
			"root code (scripts, tests or config) changed on one side and packages on the other, and root code imports and runs package code",
		);
	const overlap = [...groupReach].filter((node) => driftReach.has(node)).sort();
	if (overlap.length > 0)
		return fullRun(
			"dependency-overlap",
			`this group and main's ${facts.driftCommits} commits since the tested base both reach ${listed(overlap)}`,
		);
	return {
		path: "fast",
		reason: `nothing main changed in the ${facts.driftCommits} commits since the tested base reaches what this group changes`,
	};
}

function dependencyNames(manifestPath: string): readonly string[] {
	let text: string;
	try {
		text = readFileSync(manifestPath, "utf8");
	} catch {
		return [];
	}
	const manifest = asObject(parseJson(text));
	if (!manifest) return [];
	return DEPENDENCY_FIELDS.flatMap((field) =>
		Object.keys(asObject(manifest[field]) ?? {}),
	);
}

export function workspaceGraph(root: string = REPO_ROOT): WorkspaceGraph {
	const globs = readWorkspaceGlobs(root);
	const byName = packageDirsByName(root, globs);
	const dependents = new Map<string, string[]>();
	for (const dir of listPackageDirs(root, globs)) {
		for (const name of new Set(
			dependencyNames(join(root, dir, "package.json")),
		)) {
			const target = byName.get(name);
			if (target === undefined || target === dir) continue;
			dependents.set(target, [...(dependents.get(target) ?? []), dir]);
		}
	}
	const exists = (path: string) => existsSync(join(root, path));
	return {
		exists,
		packageOf: (path) => packageDirFor(path, { root, globs, exists }),
		dependents: (dir) => dependents.get(dir) ?? [],
	};
}

export function classifyFromGit(
	refs: Readonly<{ tested: string; base: string; head: string }>,
	cwd: string = REPO_ROOT,
	graph: WorkspaceGraph = workspaceGraph(cwd),
): MergeGroupPath {
	const git = (args: readonly string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			maxBuffer: 64 * 1024 * 1024,
		});
	const changed = (from: string, to: string): ChangedFiles => ({
		paths: git(["diff", "--name-only", "--no-renames", from, to])
			.split("\n")
			.filter((path) => path),
		complete: true,
	});
	try {
		git(["merge-base", "--is-ancestor", refs.tested, refs.base]);
	} catch {
		return fullRun(
			"tested-base-drift",
			"the tested base is not an ancestor of the merge group's base",
		);
	}
	const sideRef = { base: refs.tested, head: refs.base };
	return classifyMergeGroup({
		group: changed(refs.base, refs.head),
		drift: changed(refs.tested, refs.base),
		driftCommits: Number(
			git(["rev-list", "--count", `${refs.tested}..${refs.base}`]).trim(),
		),
		graph,
		driftRootFile: (path, side) => {
			try {
				return git(["show", `${sideRef[side]}:${path}`]);
			} catch {
				return undefined;
			}
		},
	});
}

function argument(name: string): string {
	const prefix = `--${name}=`;
	const value = process.argv
		.find((entry) => entry.startsWith(prefix))
		?.slice(prefix.length);
	if (!value) {
		console.error(
			"usage: merge-group-classifier.mts --tested=<commit> --base=<commit> --head=<commit>",
		);
		process.exit(2);
	}
	return value;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const decision = classifyFromGit({
		tested: argument("tested"),
		base: argument("base"),
		head: argument("head"),
	});
	process.stdout.write(`${JSON.stringify(decision)}\n`);
}
