import { execFileSync } from "node:child_process";
import {
	BIOME_CONFIG,
	biomeSelects,
	oxlintSelects,
} from "../lib/lint-scope.mts";
import { REPO_SCAN_TESTS } from "../lib/repo-scan-tests.ts";
import {
	isWorkspaceSlot,
	parseWorkspaceGlobs,
} from "../lib/workspace-packages.mts";
import {
	affectedLanes,
	packageLaneGlobs,
	type ReadRootFile,
	type RootConfigPath,
	rootLintScriptsChanged,
	undeclaredUsersIn,
} from "./affected-lanes.mts";

export type Delta = Readonly<{
	packages: ReadonlySet<string>;
	everything: string | undefined;
	oxlintInputs: boolean;
	biomeInputs: boolean;
	oxlintFiles: boolean;
	biomeFiles: boolean;
	repoScanTests: readonly string[];
	changed: boolean;
}>;

export type LaneInputs = Readonly<{
	exists: (path: string) => boolean;
	globs: readonly string[];
	packageDir: (name: string) => string | undefined;
	readRootFile: ReadRootFile;
}>;

const LINT_DRIVER =
	/^scripts\/(?:checks\/lint(?:-slop-changed)?|lib\/lint-(?:cache|engines|graph|run|scope|seed))\.mts$/u;

export function deltaOf(paths: readonly string[], inputs: LaneInputs): Delta {
	const changed = [...new Set(paths)];
	const driver =
		changed.some((file) => LINT_DRIVER.test(file)) ||
		(changed.includes("package.json") &&
			rootLintScriptsChanged(inputs.readRootFile));
	const lanes =
		changed.length === 0
			? ({ mode: "skip", reason: "no change" } as const)
			: affectedLanes(
					changed,
					inputs.exists,
					inputs.globs,
					inputs.readRootFile,
					inputs.packageDir,
				);
	return {
		packages: new Set(
			lanes.mode === "filtered"
				? lanes.filters.map((filter) => filter.replace(/^--filter=\.\//u, ""))
				: [],
		),
		everything: lanes.mode === "all" ? lanes.reason : undefined,
		oxlintInputs:
			driver ||
			changed.some(
				(file) =>
					file === "oxlint.config.ts" ||
					file === ".gitignore" ||
					file.startsWith("tools/oxlint/"),
			),
		biomeInputs:
			driver ||
			changed.some(
				(file) => file === ".editorconfig" || BIOME_CONFIG.test(file),
			),
		oxlintFiles: changed.some(oxlintSelects),
		biomeFiles: changed.some(biomeSelects),
		repoScanTests: REPO_SCAN_TESTS.filter((test) => changed.includes(test)),
		changed: changed.length > 0,
	};
}

function lintOverlap(rules: Delta, source: Delta): boolean {
	return (
		(rules.oxlintInputs && source.oxlintFiles) ||
		(rules.biomeInputs && source.biomeFiles)
	);
}
export function staleReasons(base: Delta, pull: Delta): string[] {
	const pullTouches = pull.packages.size > 0 || pull.everything !== undefined;
	const baseTouches = base.packages.size > 0 || base.everything !== undefined;
	const reasons: string[] = [];
	if (base.everything !== undefined && pullTouches)
		reasons.push(
			`the base changed a workspace-wide input (${base.everything})`,
		);
	if (pull.everything !== undefined && baseTouches)
		reasons.push(
			`the pull request changes a workspace-wide input (${pull.everything}) and the base changed packages`,
		);
	const shared = [...base.packages]
		.filter((dir) => pull.packages.has(dir))
		.sort();
	if (shared.length > 0)
		reasons.push(
			`the base changed ${shared.join(", ")}, which it also changes`,
		);
	if (lintOverlap(base, pull))
		reasons.push("the base changed the lint rules or their configuration");
	if (lintOverlap(pull, base))
		reasons.push(
			"the pull request changes the lint rules or their configuration and the base changed linted files",
		);
	if (base.repoScanTests.length > 0 && pull.changed)
		reasons.push(
			`the base changed ${base.repoScanTests.join(", ")}, which scans every tracked file`,
		);
	if (pull.repoScanTests.length > 0 && base.changed)
		reasons.push(
			`the pull request changes ${pull.repoScanTests.join(", ")}, which scans every tracked file, and the base changed files`,
		);
	return reasons;
}

export type History = (...args: string[]) => string;

const READS_BLOBS: ReadonlySet<string> = new Set(["cat-file", "grep"]);

export function localHistory(cwd: string): History {
	const immutable = {
		GIT_OPTIONAL_LOCKS: "0",
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_TERMINAL_PROMPT: "0",
	};
	const offline = {
		...immutable,
		PATH: process.env.PATH,
		GIT_NO_LAZY_FETCH: "1",
		GIT_ALLOW_PROTOCOL: "",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	return (...args) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 64 * 1024 * 1024,
			env: READS_BLOBS.has(args[0] ?? "")
				? { ...process.env, ...immutable }
				: offline,
		});
}

const SHA = /^[0-9a-f]{40}$/u;

function paths(text: string): string[] {
	if (!text) return [];
	if (!text.endsWith("\0")) throw new Error("Incomplete Git path list");
	const names = text.slice(0, -1).split("\0");
	if (
		names.some(
			(name) => !name || name.trim() !== name || /[\r\n\uFFFD]/u.test(name),
		)
	)
		throw new Error("Cannot classify ambiguous Git paths");
	return names;
}

export function rootFileAt(
	git: History,
	from: string,
	to: string,
	undeclaredUsers: NonNullable<ReadRootFile["undeclaredUsers"]>,
): ReadRootFile {
	if (!SHA.test(from) || !SHA.test(to))
		throw new Error("Expected immutable commit IDs to compare");
	const read = (path: RootConfigPath, side: "base" | "head") => {
		try {
			return git("cat-file", "blob", `${side === "base" ? from : to}:${path}`);
		} catch {
			return undefined;
		}
	};
	return Object.assign(read, { undeclaredUsers });
}

function packageDirsAt(
	git: History,
	commit: string,
	names: ReadonlySet<string>,
	globs: readonly string[],
): (name: string) => string | undefined {
	let dirs: Map<string, string | undefined> | undefined;
	const read = () => {
		const found = new Map<string, string | undefined>();
		for (const path of names) {
			if (!path.endsWith("/package.json")) continue;
			const dir = path.slice(0, -"/package.json".length);
			if (!isWorkspaceSlot(dir, globs)) continue;
			const { name } = JSON.parse(git("cat-file", "blob", `${commit}:${path}`));
			found.set(name, found.has(name) ? undefined : dir);
		}
		return found;
	};
	return (name) => {
		dirs ??= read();
		return dirs.get(name);
	};
}

export function staleBase(
	git: History,
	base: string,
	head: string,
	group?: string,
): string[] {
	if (
		!SHA.test(base) ||
		!SHA.test(head) ||
		(group !== undefined && !SHA.test(group))
	)
		throw new Error("Expected immutable base and head commit IDs");
	const diff = (a: string, b: string) =>
		paths(
			git(
				"diff",
				"--name-only",
				"-z",
				"--no-renames",
				"--no-ext-diff",
				"--no-textconv",
				"--ignore-submodules=none",
				"--end-of-options",
				a,
				b,
				"--",
			),
		);
	const effective = group === undefined ? undefined : diff(base, group);
	if (effective?.length === 0) return [];
	if (git("rev-parse", "--is-shallow-repository").trim() !== "false")
		throw new Error("Checking base drift requires full history");
	const fork = git(
		"merge-base",
		"--all",
		"--end-of-options",
		base,
		head,
	).trim();
	if (!SHA.test(fork))
		throw new Error(
			"Expected one common ancestor of the base and pull request",
		);
	if (fork === base) return [];
	const drift = diff(fork, base);
	if (!drift.length) return [];
	const differing = new Set(diff(base, head));
	const pulls = [
		{
			files: diff(fork, head).filter((f) => differing.has(f)),
			from: fork,
			to: head,
		},
		{ files: effective ?? [], from: base, to: group ?? head },
	].filter(({ files }) => files.length > 0);
	if (!pulls.length) return [];
	const workspace = "pnpm-workspace.yaml";
	if (
		drift.includes(workspace) ||
		pulls.some(({ files }) => files.includes(workspace))
	)
		return ["the workspace definition changed while the branches diverged"];
	const globs = packageLaneGlobs(
		parseWorkspaceGlobs(git("cat-file", "blob", `${base}:${workspace}`)),
	);
	if (!globs.length) throw new Error("Workspace package globs are unavailable");
	const treeAt = (commit: string) => {
		const names = new Set(
			paths(
				git(
					"ls-tree",
					"-r",
					"--name-only",
					"-z",
					"--full-tree",
					commit,
					"--",
					"apps",
					"examples",
					"packages",
					"tools",
				),
			),
		);
		return {
			exists: (path: string) => names.has(path),
			packageDir: packageDirsAt(git, commit, names, globs),
		};
	};
	const baseTree = { ...treeAt(base), globs };
	const withAddedPackages = (commit: string) => {
		const pullTree = treeAt(commit);
		return {
			globs,
			exists: (path: string) => baseTree.exists(path) || pullTree.exists(path),
			packageDir: (name: string) =>
				baseTree.packageDir(name) ?? pullTree.packageDir(name),
		};
	};
	const undeclaredUsers = undeclaredUsersIn(git, [base, group ?? head], globs);
	const drifted = deltaOf(drift, {
		...baseTree,
		readRootFile: rootFileAt(git, fork, base, undeclaredUsers),
	});
	const reasons = [
		...new Set(
			pulls.flatMap(({ files, from, to }) =>
				staleReasons(
					drifted,
					deltaOf(files, {
						...withAddedPackages(to),
						readRootFile: rootFileAt(git, from, to, undeclaredUsers),
					}),
				),
			),
		),
	];
	return reasons.length === 0
		? []
		: [
				`base ${base.slice(0, 10)} and head ${head.slice(0, 10)} overlap since ${fork.slice(0, 10)}`,
				...reasons,
			];
}
