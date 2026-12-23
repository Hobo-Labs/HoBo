#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { asNumber, asObject, asText } from "./attestation.mts";
import {
	type FetchJson,
	mergeQueueEntry,
	prFabricReads,
	readGithubJson,
} from "./pr-fabric-reuse.mts";
import { localHistory, staleBase } from "./stale-base.mts";

const SHA = /^[0-9a-f]{40}$/u;
export const STALE_HEAD_ANCESTRY = 20;
const HEAD_READS = 3;
const GATE_READS = 3;
const GATE_READ_PAUSE_MS = 3_000;
export const REQUIRED_GATE = "PR impact gate";

export type GateState =
	| "success"
	| "missing"
	| "pending"
	| "failed"
	| "unreadable";

const GATE_ADVICE = {
	missing:
		"GitHub started no HoBo CI Fabric run for that commit. Take the pull request out of the queue, merge origin/main into its branch and push to start one, then queue it once the gate passes.",
	pending: "Queue the pull request again once the gate passes.",
	failed: "Fix the failure, push, and queue it once the gate passes.",
	unreadable:
		"GitHub did not give a complete answer. Queue the pull request again once its Actions API answers.",
} satisfies Record<Exclude<GateState, "success">, string>;

export type MergeResult = Readonly<{ tree: string; clean: boolean }>;
export type MergeTree = (base: string, head: string) => MergeResult;

export type GroupHeadInput = Readonly<{
	pull: number;
	base: string;
	head: string;
	groupTree: string;
	groupParents: readonly string[];
	headAncestry: readonly string[];
	mergeTree: MergeTree;
}>;

export type GroupHeadCheck =
	| Readonly<{ ok: true; tree: string; overlap: readonly string[] }>
	| Readonly<{ ok: false; stale: readonly string[]; message: string }>;

function builtFrom(input: GroupHeadInput): readonly string[] {
	const prSide = input.groupParents[1];
	if (prSide !== undefined && prSide !== input.head) return [prSide];
	return input.headAncestry.filter((candidate) => {
		if (candidate === input.head) return false;
		const merged = input.mergeTree(input.base, candidate);
		return merged.clean && merged.tree === input.groupTree;
	});
}

export function checkGroupHead(input: GroupHeadInput): GroupHeadCheck {
	const expected = input.mergeTree(input.base, input.head);
	if (expected.clean && expected.tree === input.groupTree)
		return { ok: true, tree: expected.tree, overlap: [] };
	const stale = builtFrom(input);
	const merged = expected.clean
		? `merges to tree ${expected.tree}`
		: "conflicts with the base";
	const source =
		stale.length > 0
			? `The group was built from a stale PR-side commit: ${stale.join(" or ")}.`
			: "The PR-side commit the group was built from could not be named.";
	return {
		ok: false,
		stale,
		message: `Merge group tree ${input.groupTree} does not match PR #${input.pull}'s current head ${input.head}, which ${merged} on base ${input.base}. ${source} Queue the pull request again so GitHub rebuilds the group from ${input.head}.`,
	};
}

function git(cwd: string, args: readonly string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0)
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
	return result.stdout.trim();
}

export function gitMergeTree(cwd: string): MergeTree {
	return (base, head) => {
		const result = spawnSync(
			"git",
			[
				"merge-tree",
				"--write-tree",
				"--no-messages",
				"--end-of-options",
				base,
				head,
			],
			{ cwd, encoding: "utf8" },
		);
		const tree = result.stdout.split("\n")[0]?.trim() ?? "";
		if ((result.status !== 0 && result.status !== 1) || !SHA.test(tree))
			throw new Error(
				`git merge-tree ${base} ${head} failed: ${result.stderr.trim()}`,
			);
		return { tree, clean: result.status === 0 };
	};
}

function ensureCommit(cwd: string, sha: string): void {
	const present = spawnSync(
		"git",
		["cat-file", "-e", "--end-of-options", `${sha}^{commit}`],
		{
			cwd,
		},
	);
	if (present.status !== 0)
		git(cwd, ["fetch", "--no-tags", "--quiet", "origin", sha]);
}

export async function checkCheckout(
	options: Readonly<{
		cwd: string;
		ref: string;
		base: string;
		readHead: (pull: number) => Promise<string | undefined>;
		readGate: (head: string) => Promise<GateState>;
	}>,
): Promise<GroupHeadCheck> {
	const entry = mergeQueueEntry(options.ref);
	if (!entry)
		throw new Error(`${options.ref} is not a merge-queue branch of main`);
	const base = options.base.trim().toLowerCase();
	if (!SHA.test(base)) throw new Error(`Unreadable merge-group base ${base}`);
	const head = (await options.readHead(entry.number))?.trim().toLowerCase();
	if (!head || !SHA.test(head))
		throw new Error(
			`The current head of PR #${entry.number} could not be read`,
		);
	const gate = await options.readGate(head);
	if (gate !== "success")
		throw new Error(
			`PR #${entry.number} is in the merge queue but "${REQUIRED_GATE}" is ${gate} on its current head ${head}. ${GATE_ADVICE[gate]}`,
		);
	ensureCommit(options.cwd, head);
	const [group, ...groupParents] = git(options.cwd, [
		"rev-list",
		"--parents",
		"--max-count=1",
		"HEAD",
	]).split(" ");
	const checked = checkGroupHead({
		pull: entry.number,
		base,
		head,
		groupTree: git(options.cwd, ["rev-parse", "HEAD^{tree}"]),
		groupParents,
		headAncestry: git(options.cwd, [
			"rev-list",
			"--first-parent",
			`--max-count=${STALE_HEAD_ANCESTRY}`,
			head,
		]).split("\n"),
		mergeTree: gitMergeTree(options.cwd),
	});
	if (!checked.ok) return checked;
	if (
		!group ||
		groupParents[0] !== base ||
		groupParents.length > 2 ||
		(groupParents.length === 2 && groupParents[1] !== head)
	)
		throw new Error(
			"Merge group parents do not match the event base and current pull request head",
		);
	const run = localHistory(options.cwd);
	for (const ancestor of ["refs/remotes/origin/main", entry.base]) {
		if (ancestor !== base) run("merge-base", "--is-ancestor", ancestor, base);
	}
	return { ...checked, overlap: staleBase(run, base, head, group) };
}

export function currentHeadReader(
	options: Readonly<{
		apiUrl: string;
		repository: string;
		token: string;
		fetch: FetchJson;
	}>,
): (pull: number) => Promise<string | undefined> {
	const reads = prFabricReads({ ...options, entryBase: "" });
	return async (pull) => {
		for (let attempt = 1; attempt <= HEAD_READS; attempt += 1) {
			const answer = await reads.pull(pull);
			if (answer?.number === pull && answer.head?.sha) return answer.head.sha;
		}
		return undefined;
	};
}

async function readGateOnce(
	read: (path: string) => Promise<ReturnType<typeof asObject>>,
	head: string,
): Promise<GateState> {
	const listing = await read(
		`/actions/workflows/hobo-ci.yml/runs?head_sha=${head}&event=pull_request&per_page=100`,
	);
	const rows = listing?.workflow_runs;
	if (!Array.isArray(rows) || rows.length !== listing?.total_count)
		return "unreadable";
	if (rows.length === 0) return "missing";
	const runs = rows.map((row) => {
		const run = asObject(row);
		return {
			id: asNumber(run?.id),
			serial: asNumber(run?.run_number) ?? 0,
			head: asText(run?.head_sha),
		};
	});
	if (runs.some((run) => run.serial < 1 || run.head !== head))
		return "unreadable";
	const newest = runs.reduce((a, b) => (b.serial > a.serial ? b : a));
	if (!Number.isSafeInteger(newest.id)) return "unreadable";
	const answer = await read(
		`/actions/runs/${newest.id}/jobs?filter=latest&per_page=100`,
	);
	const jobs = answer?.jobs;
	if (!Array.isArray(jobs) || jobs.length !== answer?.total_count)
		return "unreadable";
	const gates = jobs
		.map(asObject)
		.filter((job) => asText(job?.name) === REQUIRED_GATE);
	if (gates.length > 1) return "unreadable";
	const [gate] = gates;
	if (!gate || asText(gate.status) !== "completed") return "pending";
	if (asText(gate.head_sha) !== head) return "unreadable";
	return asText(gate.conclusion) === "success" ? "success" : "failed";
}

export function requiredGateReader(
	options: Readonly<{
		apiUrl: string;
		repository: string;
		token: string;
		fetch: FetchJson;
		pause?: (milliseconds: number) => Promise<void>;
	}>,
): (head: string) => Promise<GateState> {
	const pause =
		options.pause ?? ((milliseconds: number) => sleep(milliseconds));
	const base = `${options.apiUrl.replace(/\/$/u, "")}/repos/${options.repository}`;
	const read = (path: string) =>
		readGithubJson(options.fetch, `${base}${path}`, options.token);
	return async (head) => {
		let state: GateState = "unreadable";
		for (let attempt = 1; attempt <= GATE_READS; attempt += 1) {
			if (attempt > 1) await pause(GATE_READ_PAUSE_MS);
			try {
				state = await readGateOnce(read, head);
			} catch {
				state = "unreadable";
			}
			if (state === "success" || state === "failed") return state;
		}
		return state;
	};
}

async function main(): Promise<void> {
	const api = {
		apiUrl: process.env.GITHUB_API_URL ?? "https://api.github.com",
		repository: process.env.GITHUB_REPOSITORY ?? "",
		token: process.env.GITHUB_TOKEN ?? "",
		fetch,
	};
	const check = await checkCheckout({
		cwd: process.cwd(),
		ref: process.env.GITHUB_REF ?? "",
		base: process.env.MERGE_GROUP_BASE_SHA ?? "",
		readHead: currentHeadReader(api),
		readGate: requiredGateReader(api),
	});
	if (check.ok) {
		console.log(`Merge group tree ${check.tree} matches the PR's current head`);
		if (check.overlap.length > 0)
			console.log(
				`::notice title=Validating as a refreshed pull request::Overlap: ${check.overlap.join(". ")}. Every pull request lane runs on this merged tree without checkpoint reuse.`,
			);
		if (process.env.GITHUB_OUTPUT)
			appendFileSync(
				process.env.GITHUB_OUTPUT,
				`refresh=${check.overlap.length > 0}\n`,
			);
		return;
	}
	console.log(`::error title=Stale merge group::${check.message}`);
	process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	try {
		await main();
	} catch (error) {
		console.log(
			`::error title=Merge group head unchecked::${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	}
}
