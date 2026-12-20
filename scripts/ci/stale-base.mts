import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { REPO_SCAN_TESTS } from "../lib/repo-scan-tests.ts";
import { affectedLanes } from "./affected-lanes.mts";

export type Delta = Readonly<{
	packages: ReadonlySet<string>;
	everything: string | undefined;
	lintInputs: boolean;
	lintable: boolean;
	repoScanTests: readonly string[];
	changed: boolean;
}>;

const LINT_INPUTS = [
	/^oxlint\.config\.ts$/u,
	/^biome\.json$/u,
	/^tools\/oxlint\//u,
	/^scripts\/checks\/lint\.mts$/u,
	/^scripts\/lib\/lint-scope\.mts$/u,
];

const LINTED_ROOTS = /^(?:packages|apps|tools|scripts|test|examples)\//u;

export function deltaOf(
	paths: readonly string[],
	exists: (path: string) => boolean = existsSync,
): Delta {
	const changed = paths.map((path) => path.trim()).filter(Boolean);
	const lanes =
		changed.length === 0
			? ({ mode: "skip", reason: "no change" } as const)
			: affectedLanes(changed, exists);
	return {
		packages: new Set(
			lanes.mode === "filtered"
				? lanes.filters.map((filter) => filter.replace(/^--filter=\.\//u, ""))
				: [],
		),
		everything: lanes.mode === "all" ? lanes.reason : undefined,
		lintInputs: changed.some((path) =>
			LINT_INPUTS.some((input) => input.test(path)),
		),
		lintable: changed.some((path) => LINTED_ROOTS.test(path)),
		repoScanTests: REPO_SCAN_TESTS.filter((test) => changed.includes(test)),
		changed: changed.length > 0,
	};
}

export function staleReasons(main: Delta, pull: Delta): string[] {
	const pullTouches = pull.packages.size > 0 || pull.everything !== undefined;
	const mainTouches = main.packages.size > 0 || main.everything !== undefined;
	const reasons: string[] = [];
	if (main.everything !== undefined && pullTouches)
		reasons.push(`main changed a workspace-wide input (${main.everything})`);
	if (pull.everything !== undefined && mainTouches)
		reasons.push(
			`the pull request changes a workspace-wide input (${pull.everything}) and main changed packages`,
		);
	const shared = [...main.packages]
		.filter((dir) => pull.packages.has(dir))
		.sort();
	if (shared.length > 0)
		reasons.push(`main changed ${shared.join(", ")}, which it also changes`);
	if (main.lintInputs && pull.lintable)
		reasons.push("main changed the lint rules or their configuration");
	if (pull.lintInputs && main.lintable)
		reasons.push(
			"the pull request changes the lint rules or their configuration and main changed linted files",
		);
	if (main.repoScanTests.length > 0 && pull.changed)
		reasons.push(
			`main changed ${main.repoScanTests.join(", ")}, which scans every tracked file`,
		);
	if (pull.repoScanTests.length > 0 && main.changed)
		reasons.push(
			`the pull request changes ${pull.repoScanTests.join(", ")}, which scans every tracked file, and main changed files since its checks ran`,
		);
	return reasons;
}

type Git = (...args: string[]) => string;

export type Staleness = Readonly<{
	testedBase: string;
	mainTip: string;
	reasons: readonly string[];
}>;

export function staleness(
	git: Git,
	testedBase: string,
	mainTip: string,
	head: string,
	exists?: (path: string) => boolean,
): Staleness {
	const lines = (...args: string[]) =>
		git(...args)
			.split("\n")
			.filter((line) => line !== "");
	const forkPoint = git("merge-base", mainTip, head).trim();
	return {
		testedBase,
		mainTip,
		reasons: staleReasons(
			deltaOf(lines("diff", "--name-only", testedBase, mainTip), exists),
			deltaOf(lines("diff", "--name-only", forkPoint, head), exists),
		),
	};
}

export function groupStaleness(
	git: Git,
	testedBase: string,
	groupBase: string,
	groupHead: string,
	exists?: (path: string) => boolean,
): Staleness {
	const lines = (...args: string[]) =>
		git(...args)
			.split("\n")
			.filter((line) => line !== "");
	return {
		testedBase,
		mainTip: groupBase,
		reasons: staleReasons(
			deltaOf(lines("diff", "--name-only", testedBase, groupBase), exists),
			deltaOf(lines("diff", "--name-only", groupBase, groupHead), exists),
		),
	};
}

export const PASSING_RUN_QUERY =
	'[.workflow_runs[] | select(.path == ".github/workflows/hobo-ci.yml") | .created_at] | max // ""';

export function passingRunsPath(repo: string, head: string): string {
	return `repos/${repo}/actions/runs?head_sha=${head}&event=pull_request&status=success&per_page=100`;
}

export function describeGroupStaleness(
	head: string,
	found: Staleness | undefined,
): string[] {
	if (found === undefined)
		return [
			`stale base: no passing HoBo CI Fabric pull request run on ${head.slice(0, 10)}; merge origin/main and re-run`,
		];
	if (found.reasons.length === 0) return [];
	return [
		`stale base: ${head.slice(0, 10)} was checked on main at ${found.testedBase.slice(0, 10)}, and this group is based on ${found.mainTip.slice(0, 10)}; merge origin/main and re-run`,
		...found.reasons.map((reason) => `  ${reason}`),
	];
}

export function testedBaseAt(
	git: Git,
	mainTip: string,
	createdAt: string,
): string | undefined {
	const base = git(
		"rev-list",
		"-1",
		"--first-parent",
		`--before=${createdAt}`,
		mainTip,
	).trim();
	return base === "" ? undefined : base;
}

export function describeStaleness(
	number: number,
	branch: string,
	found: Staleness,
): string[] {
	if (found.reasons.length === 0) return [];
	return [
		`#${number}: refused: its checks ran on main at ${found.testedBase.slice(0, 10)}, and main is now ${found.mainTip.slice(0, 10)}; merge origin/main into ${branch} and let its checks pass again`,
		...found.reasons.map((reason) => `  ${reason}`),
	];
}

function parseArgs(args: readonly string[]) {
	let head: string | undefined;
	let testedBase: string | undefined;
	let main = "origin/main";
	for (const arg of args) {
		const [flag, value] = arg.split("=", 2);
		if (arg === "--") continue;
		if (flag === "--head" && value) head = value;
		else if (flag === "--tested-base" && value) testedBase = value;
		else if (flag === "--main" && value) main = value;
		else
			throw new Error(
				"Usage: node scripts/ci/stale-base.mts --head=<sha> --tested-base=<sha> [--main=origin/main]",
			);
	}
	if (head === undefined || testedBase === undefined)
		throw new Error("--head and --tested-base are required");
	return { head, testedBase, main };
}

function checkMergeGroup(git: Git): string[] {
	const repo = process.env.GITHUB_REPOSITORY ?? "";
	const groupBase =
		process.env.MERGE_GROUP_BASE_SHA || git("rev-parse", "HEAD^1").trim();
	const head = git("rev-parse", "HEAD^2").trim();
	const createdAt = execFileSync(
		"gh",
		["api", "--jq", PASSING_RUN_QUERY, "--", passingRunsPath(repo, head)],
		{ encoding: "utf8" },
	).trim();
	const tested =
		createdAt === "" ? undefined : testedBaseAt(git, groupBase, createdAt);
	return describeGroupStaleness(
		head,
		tested === undefined
			? undefined
			: groupStaleness(git, tested, groupBase, "HEAD"),
	);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href &&
	process.argv.includes("--merge-group")
) {
	const git: Git = (...args) => execFileSync("git", args, { encoding: "utf8" });
	const refusals = checkMergeGroup(git);
	for (const line of refusals) console.log(line);
	if (refusals.length > 0) process.exitCode = 1;
	else
		console.log(
			"stale base: the pull request was checked against a current base",
		);
} else if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const { head, testedBase, main } = parseArgs(process.argv.slice(2));
	const git: Git = (...args) => execFileSync("git", args, { encoding: "utf8" });
	const found = staleness(git, testedBase, git("rev-parse", main).trim(), head);
	for (const reason of found.reasons) console.log(reason);
	if (found.reasons.length > 0) process.exitCode = 1;
}
