import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { affectedLanes, cliRootFileReader } from "./affected-lanes.mts";
import { planDependentTests, readRepo } from "./dependent-tests.mts";
import { parseLaneCheckpointName } from "./pr-fabric-reuse.mts";
import { type Git, provenTreeBase, runGit } from "./proven-tree.mts";

const CHECKPOINT_LANES = [
	"scripts-tests",
	"workspace-tests",
	"state-machine-verification",
	"release-integration",
] as const;
const POLICY = [
	".github/workflows/hobo-ci.yml",
	".github/actions",
	".hobo/ci.json",
	"scripts/ci",
];
const SHA = /^[0-9a-f]{40}$/u;

type Result = Readonly<{ id: string; status: string }>;

export function shardCount(lane: string, planned: readonly string[]): number {
	const shards = planned.filter(
		(id) => id === lane || id.startsWith(`${lane}:`),
	);
	const count = shards.length;
	return count > 0 &&
		count <= 9 &&
		Array.from(
			{ length: count },
			(_, index) => `${lane}:${index}/${count}`,
		).every((id) => shards.includes(id))
		? count
		: 0;
}

export function completeLaneCounts(
	planned: readonly string[],
	results: readonly Result[],
): readonly number[] {
	const seen = new Map<string, boolean>();
	for (const result of results)
		seen.set(result.id, !seen.has(result.id) && result.status === "passed");
	return CHECKPOINT_LANES.map((lane) => {
		const count = shardCount(lane, planned);
		return planned
			.filter((id) => id.startsWith(`${lane}:`))
			.every((id) => seen.get(id) === true)
			? count
			: 0;
	});
}

function runtimeKey(env: NodeJS.ProcessEnv): readonly string[] | undefined {
	if (
		env.RUNNER_ENVIRONMENT !== "github-hosted" ||
		!env.ImageOS ||
		!env.ImageVersion
	)
		return undefined;
	return [
		process.platform,
		process.arch,
		process.versions.node,
		env.ImageOS,
		env.ImageVersion,
		env.HOBO_TURBO_USE_AFFECTED ?? "",
	];
}

function checkpointBinding(
	base: string,
	env: NodeJS.ProcessEnv,
	git: Git,
): string {
	const runtime = runtimeKey(env);
	if (!runtime || !SHA.test(base)) return "";
	const baseTree = git(["rev-parse", `${base}^{tree}`]);
	return baseTree && SHA.test(baseTree)
		? createHash("sha256")
				.update(JSON.stringify([baseTree, runtime]))
				.digest("hex")
		: "";
}

export function checkpointName(
	input: Readonly<{
		commit: string;
		base: string;
		planned: readonly string[];
		results: readonly Result[];
		env: NodeJS.ProcessEnv;
		git: Git;
	}>,
): string {
	if (!SHA.test(input.commit)) return "";
	const binding = checkpointBinding(input.base, input.env, input.git);
	const counts = completeLaneCounts(input.planned, input.results);
	return binding && counts.some(Boolean)
		? `pr-fabric-lanes-v2-${input.commit}-${binding}-${counts.join("")}`
		: "";
}

export function verifiedCheckpointLanes(
	input: Readonly<{
		name: string;
		proven: string;
		tree: string;
		base: string;
		planned: readonly string[];
		env: NodeJS.ProcessEnv;
		git: Git;
		workspaceCovered: (base: string, git: Git) => boolean;
	}>,
): string[] {
	const { name, proven, tree, base, planned, env, git } = input;
	const match = parseLaneCheckpointName(name);
	if (
		!match ||
		match.commit !== proven ||
		checkpointBinding(base, env, git) !== match.binding
	)
		return [];
	if (
		provenTreeBase({ proven, tree, base, git, verifyOnly: true }).base !==
		proven
	)
		return [];
	if (git(["rev-parse", "HEAD^{tree}"]) !== tree) return [];
	if (git(["merge-base", "--is-ancestor", base, "HEAD"]) === undefined)
		return [];
	const trusted = git(["merge-base", "refs/remotes/origin/main", base]);
	if (
		!trusted ||
		git(["diff", "--quiet", trusted, proven, "--", ...POLICY]) === undefined
	)
		return [];
	return CHECKPOINT_LANES.flatMap((lane, index) => {
		const count = Number(match.counts[index]);
		if (!count || shardCount(lane, planned) !== count) return [];
		if (
			lane === "workspace-tests" &&
			(env.HOBO_TURBO_USE_AFFECTED === "1" ||
				!input.workspaceCovered(base, git))
		)
			return [];
		return planned.filter((id) => id.startsWith(`${lane}:`));
	});
}

function workspaceCovered(base: string, git: Git): boolean {
	const diff = git(["diff", "--name-only", base, "HEAD"]);
	if (diff === undefined) return false;
	const paths = diff.split("\n");
	const readRootFile = cliRootFileReader(base);
	return (
		affectedLanes(paths, undefined, undefined, readRootFile).mode !== "all" ||
		planDependentTests(paths, readRepo(), readRootFile).mode === "all"
	);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const [action, ...args] = process.argv.slice(2);
	const env = process.env;
	const git = runGit;
	if (action === "record") {
		const [file, list] = args;
		const base = git(["rev-parse", "HEAD^1"]);
		if (!file || !list || !base)
			throw new Error("missing PR checkpoint inputs");
		const results = JSON.parse(readFileSync(file, "utf8")) as Result[];
		console.log(
			checkpointName({
				commit: env.GITHUB_SHA ?? "",
				base,
				planned: list.split(","),
				results,
				env,
				git,
			}),
		);
	} else if (action === "verify") {
		const planned = (args[0] ?? "").split(",");
		const covered = new Set(
			verifiedCheckpointLanes({
				name: env.PROVEN_LANE_CHECKPOINT ?? "",
				proven: env.PROVEN_PR_BASE ?? "",
				tree: env.PROVEN_PR_TREE ?? "",
				base: env.CI_BASE ?? "",
				planned,
				env,
				git,
				workspaceCovered,
			}),
		);
		if (covered.size)
			console.error(`Verified lane checkpoints: ${[...covered].join(", ")}`);
		console.log(planned.filter((id) => !covered.has(id)).join(","));
	} else {
		throw new Error("expected record or verify");
	}
}
