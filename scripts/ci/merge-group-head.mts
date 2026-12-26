#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	asNumber,
	asObject,
	asText,
	type JsonObject,
	parseJson,
} from "./attestation.mts";
import { mergeQueueEntry } from "./pr-fabric-reuse.mts";
import { localHistory, staleBase } from "./stale-base.mts";

const SHA = /^[0-9a-f]{40}$/u;
export const STALE_HEAD_ANCESTRY = 20;
const SETTLING_READS = 3;
const SETTLING_PAUSE_MS = 3_000;
export const UNREADABLE_BUDGET_MS = 7 * 60_000;
const BACKOFF_MS = {
	limited: [60_000, 120_000],
	passing: [3_000, 60_000],
	lasting: [SETTLING_PAUSE_MS, SETTLING_PAUSE_MS],
} as const;
const JITTER = 0.25;
export const REQUIRED_GATE = "PR impact gate";

export type GateState =
	| "success"
	| "missing"
	| "pending"
	| "failed"
	| "unreadable";

export type GateAnswer =
	| Readonly<{ state: Exclude<GateState, "unreadable"> }>
	| Readonly<{ state: "unreadable"; why: string }>;

export type HeadAnswer =
	| Readonly<{ sha: string; parentLayer?: string | undefined }>
	| Readonly<{ sha?: undefined; parentLayer?: undefined; why: string }>;

const GATE_ADVICE = {
	missing:
		"GitHub started no HoBo CI Fabric run for that commit. Take the pull request out of the queue, merge origin/main into its branch and push to start one, then queue it once the gate passes.",
	pending: "Queue the pull request again once the gate passes.",
	failed: "Fix the failure, push, and queue it once the gate passes.",
	unreadable:
		"GitHub did not give a complete answer. Queue the pull request again once its Actions API answers.",
} satisfies Record<Exclude<GateState, "success">, string>;

export type MergeResult = Readonly<{ tree: string; clean: boolean }>;
export type MergeTree = (
	base: string,
	head: string,
	mergeBase?: string,
) => MergeResult;

export type GroupHeadInput = Readonly<{
	pull: number;
	base: string;
	head: string;
	groupTree: string;
	groupParents: readonly string[];
	headAncestry: readonly string[];
	baseTree: string;
	parentLayer: string | undefined;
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

function appliesOnlyThisLayer(
	input: GroupHeadInput,
	parentLayer: string,
): boolean {
	const parentOntoBase = input.mergeTree(input.base, parentLayer);
	if (!parentOntoBase.clean || parentOntoBase.tree !== input.baseTree)
		return false;
	const layer = input.mergeTree(input.base, input.head, parentLayer);
	return layer.clean && layer.tree === input.groupTree;
}

export function checkGroupHead(input: GroupHeadInput): GroupHeadCheck {
	const expected = input.mergeTree(input.base, input.head);
	if (expected.clean && expected.tree === input.groupTree)
		return { ok: true, tree: expected.tree, overlap: [] };
	if (
		input.parentLayer !== undefined &&
		appliesOnlyThisLayer(input, input.parentLayer)
	)
		return {
			ok: true,
			tree: input.groupTree,
			overlap: [
				`the group applies PR #${input.pull}'s own diff on top of its parent layer ${input.parentLayer}, which the base already holds`,
			],
		};
	const stale = builtFrom(input);
	const merged = expected.clean
		? `merges to tree ${expected.tree}`
		: "conflicts with the base";
	const source =
		stale.length > 0
			? `The group was built from a stale PR-side commit: ${stale.join(" or ")}.`
			: "The PR-side commit the group was built from could not be named.";
	const advice = expected.clean
		? `Queue the pull request again so GitHub rebuilds the group from ${input.head}.`
		: "Queueing this head again fails the same way. Merge origin/main into the branch, resolve the conflict and push, then queue the pull request once its gate passes.";
	return {
		ok: false,
		stale,
		message: `Merge group tree ${input.groupTree} does not match PR #${input.pull}'s current head ${input.head}, which ${merged} on base ${input.base}. ${source} ${advice}`,
	};
}

function git(cwd: string, args: readonly string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0)
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
	return result.stdout.trim();
}

export function gitMergeTree(cwd: string): MergeTree {
	return (base, head, mergeBase) => {
		const result = spawnSync(
			"git",
			[
				"merge-tree",
				"--write-tree",
				"--no-messages",
				...(mergeBase === undefined ? [] : [`--merge-base=${mergeBase}`]),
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

function isAncestor(cwd: string, ancestor: string, head: string): boolean {
	return (
		SHA.test(ancestor) &&
		spawnSync(
			"git",
			["merge-base", "--is-ancestor", "--end-of-options", ancestor, head],
			{ cwd },
		).status === 0
	);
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
		readHead: (pull: number) => Promise<HeadAnswer>;
		readGate: (head: string) => Promise<GateAnswer>;
	}>,
): Promise<GroupHeadCheck> {
	const entry = mergeQueueEntry(options.ref);
	if (!entry)
		throw new Error(`${options.ref} is not a merge-queue branch of main`);
	const base = options.base.trim().toLowerCase();
	if (!SHA.test(base)) throw new Error(`Unreadable merge-group base ${base}`);
	const current = await options.readHead(entry.number);
	const head = current.sha?.trim().toLowerCase();
	if (!head || !SHA.test(head))
		throw new Error(
			`The current head of PR #${entry.number} could not be read${current.sha === undefined ? `: ${current.why}` : ""}`,
		);
	const gate = await options.readGate(head);
	if (gate.state !== "success")
		throw new Error(
			`PR #${entry.number} is in the merge queue but "${REQUIRED_GATE}" is ${gate.state} on its current head ${head}${gate.state === "unreadable" ? ` (${gate.why})` : ""}. ${GATE_ADVICE[gate.state]}`,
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
		baseTree: git(options.cwd, ["rev-parse", `${base}^{tree}`]),
		parentLayer:
			current.parentLayer !== undefined &&
			isAncestor(options.cwd, current.parentLayer, head)
				? current.parentLayer
				: undefined,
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
	return {
		...checked,
		overlap: [...checked.overlap, ...staleBase(run, base, head, group)],
	};
}

export type GithubFetch = (
	url: string,
	init: RequestInit,
) => Promise<Pick<Response, "ok" | "status" | "headers" | "text">>;

const LASTING_STATUS: ReadonlySet<number> = new Set([401, 403, 404, 422]);
const LISTING_PAGE = 100;

type Unreadable = Readonly<{
	why: string;
	kind: "limited" | "passing" | "lasting";
	notBeforeMs?: number | undefined;
}>;

class UnreadableAnswer extends Error {
	readonly answer: Unreadable;

	constructor(answer: Unreadable) {
		super(answer.why);
		this.answer = answer;
	}
}

type Read = (path: string) => Promise<
	Readonly<{
		body: JsonObject | undefined;
		incomplete: (why: string, kind?: "passing" | "lasting") => UnreadableAnswer;
	}>
>;

function headerNumber(headers: Headers, name: string): number | undefined {
	const text = headers.get(name)?.trim() ?? "";
	return /^\d+$/u.test(text) ? Number(text) : undefined;
}

function quota(headers: Headers): string {
	const remaining = headerNumber(headers, "x-ratelimit-remaining");
	const limit = headerNumber(headers, "x-ratelimit-limit");
	const reset = headerNumber(headers, "x-ratelimit-reset");
	const retryAfter = headers.get("retry-after")?.trim();
	return [
		remaining === undefined
			? "rate limit remaining not given"
			: `rate limit remaining ${remaining} of ${limit ?? "unknown"}`,
		reset === undefined ? "" : `resets ${new Date(reset * 1000).toISOString()}`,
		retryAfter ? `retry-after ${retryAfter}` : "",
	]
		.filter(Boolean)
		.join(", ");
}

function notBefore(headers: Headers, nowMs: number): number | undefined {
	const retryAfter = headers.get("retry-after")?.trim() ?? "";
	const atMs = /^\d+$/u.test(retryAfter)
		? nowMs + Number(retryAfter) * 1000
		: Date.parse(retryAfter);
	if (Number.isFinite(atMs)) return atMs;
	const reset = headerNumber(headers, "x-ratelimit-reset");
	return headerNumber(headers, "x-ratelimit-remaining") === 0 &&
		reset !== undefined
		? reset * 1000
		: undefined;
}

function rateLimited(status: number, headers: Headers, text: string): boolean {
	return (
		status === 429 ||
		(status === 403 &&
			(headers.has("retry-after") ||
				!headerNumber(headers, "x-ratelimit-remaining") ||
				/rate limit|abuse/iu.test(text)))
	);
}

function githubRead(options: GithubReadOptions, now: () => number): Read {
	const base = `${options.apiUrl.replace(/\/$/u, "")}/repos/${options.repository}`;
	return async (path) => {
		const response = await options.fetch(`${base}${path}`, {
			signal: AbortSignal.timeout(15_000),
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${options.token}`,
				"X-GitHub-Api-Version": "2022-11-28",
			},
		});
		const text = await response.text();
		if (!response.ok) {
			const notBeforeMs = notBefore(response.headers, now());
			let said: string | undefined;
			try {
				said = asText(asObject(parseJson(text))?.message);
			} catch {
				said = undefined;
			}
			throw new UnreadableAnswer({
				why: `GitHub answered ${response.status}${said ? ` "${said.replace(/\s+/gu, " ").slice(0, 160)}"` : ""} at ${path.split("?")[0]}, ${quota(response.headers)}`,
				kind: rateLimited(response.status, response.headers, text)
					? "limited"
					: LASTING_STATUS.has(response.status)
						? "lasting"
						: "passing",
				notBeforeMs,
			});
		}
		return {
			body: asObject(parseJson(text)),
			incomplete: (why, kind = "passing") =>
				new UnreadableAnswer({
					why: `${why}, ${quota(response.headers)}`,
					kind,
				}),
		};
	};
}

type GithubReadOptions = Readonly<{
	apiUrl: string;
	repository: string;
	token: string;
	fetch: GithubFetch;
}>;

export type Clock = Readonly<{
	now: () => number;
	pause: (milliseconds: number) => Promise<void>;
	random: () => number;
}>;

const SYSTEM_CLOCK: Clock = {
	now: Date.now,
	pause: (milliseconds) => sleep(milliseconds),
	random: Math.random,
};

type Patience = <T>(
	attempt: () => Promise<T>,
) => Promise<Readonly<{ value: T }> | Readonly<{ why: string }>>;

function patience(clock: Clock, log: (line: string) => void): Patience {
	let deadlineMs: number | undefined;
	return async (attempt) => {
		let lasting = 0;
		for (let failures = 1; ; failures += 1) {
			let unreadable: Unreadable;
			try {
				return { value: await attempt() };
			} catch (error) {
				unreadable =
					error instanceof UnreadableAnswer
						? error.answer
						: {
								why: error instanceof Error ? error.message : String(error),
								kind: "passing",
							};
			}
			const nowMs = clock.now();
			deadlineMs ??= nowMs + UNREADABLE_BUDGET_MS;
			const leftMs = deadlineMs - nowMs;
			const askedMs = Math.max(0, (unreadable.notBeforeMs ?? nowMs) - nowMs);
			if (unreadable.kind === "lasting") lasting += 1;
			if (leftMs <= 0 || askedMs > leftMs || lasting === SETTLING_READS)
				return { why: `${unreadable.why}, after ${failures} reads` };
			const [firstMs, mostMs] = BACKOFF_MS[unreadable.kind];
			const backoffMs = Math.min(mostMs, firstMs * 2 ** (failures - 1));
			const waitMs = Math.ceil(
				Math.min(
					leftMs,
					Math.max(askedMs, backoffMs) * (1 + JITTER * clock.random()),
				),
			);
			log(`${unreadable.why}; reading again in ${Math.ceil(waitMs / 1000)} s`);
			await clock.pause(waitMs);
		}
	};
}

function partialListing(
	{ body, incomplete }: Awaited<ReturnType<Read>>,
	listed: number,
	what: "runs" | "jobs",
): UnreadableAnswer {
	const total = asNumber(body?.total_count);
	return incomplete(
		`GitHub listed ${listed} of ${total ?? "an unknown number of"} ${what}`,
		total !== undefined && total > LISTING_PAGE ? "lasting" : "passing",
	);
}

async function readGateOnce(
	read: Read,
	head: string,
): Promise<Exclude<GateState, "unreadable">> {
	const listing = await read(
		`/actions/workflows/hobo-ci.yml/runs?head_sha=${head}&event=pull_request&per_page=100`,
	);
	const rows = listing.body?.workflow_runs;
	if (!Array.isArray(rows)) throw listing.incomplete("GitHub listed no runs");
	if (rows.length !== listing.body?.total_count)
		throw partialListing(listing, rows.length, "runs");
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
		throw listing.incomplete("GitHub listed a run of another commit");
	const newest = runs.reduce((a, b) => (b.serial > a.serial ? b : a));
	if (!Number.isSafeInteger(newest.id))
		throw listing.incomplete("GitHub listed a run without an ID");
	const answer = await read(
		`/actions/runs/${newest.id}/jobs?filter=latest&per_page=100`,
	);
	const jobs = answer.body?.jobs;
	if (!Array.isArray(jobs)) throw answer.incomplete("GitHub listed no jobs");
	if (jobs.length !== answer.body?.total_count)
		throw partialListing(answer, jobs.length, "jobs");
	const gates = jobs
		.map(asObject)
		.filter((job) => asText(job?.name) === REQUIRED_GATE);
	if (gates.length > 1)
		throw answer.incomplete(`GitHub listed ${gates.length} gate jobs`);
	const [gate] = gates;
	if (!gate || asText(gate.status) !== "completed") return "pending";
	if (asText(gate.head_sha) !== head)
		throw answer.incomplete("GitHub listed a gate job of another commit");
	return asText(gate.conclusion) === "success" ? "success" : "failed";
}

export type MergeGroupReads = Readonly<{
	readHead: (pull: number) => Promise<HeadAnswer>;
	readGate: (head: string) => Promise<GateAnswer>;
}>;

export function mergeGroupReads(
	options: GithubReadOptions &
		Readonly<{ clock?: Clock; log?: (line: string) => void }>,
): MergeGroupReads {
	const clock = options.clock ?? SYSTEM_CLOCK;
	const read = githubRead(options, clock.now);
	const patiently = patience(clock, options.log ?? console.log);
	return {
		readHead: async (pull) => {
			const answer = await patiently(async () => {
				const { body, incomplete } = await read(`/pulls/${pull}`);
				const sha = asText(asObject(body?.head)?.sha);
				if (asNumber(body?.number) !== pull || !sha)
					throw incomplete("GitHub gave no head commit");
				const target = asObject(body?.base);
				const targetBranch = asText(target?.ref);
				const parentLayer = asText(target?.sha);
				return parentLayer && targetBranch && targetBranch !== "main"
					? { sha, parentLayer }
					: { sha };
			});
			return "why" in answer ? answer : answer.value;
		},
		readGate: async (head) => {
			for (let settling = 1; ; settling += 1) {
				const answer = await patiently(() => readGateOnce(read, head));
				if ("why" in answer) return { state: "unreadable", why: answer.why };
				const state = answer.value;
				if (
					state === "success" ||
					state === "failed" ||
					settling === SETTLING_READS
				)
					return { state };
				await clock.pause(SETTLING_PAUSE_MS);
			}
		},
	};
}

async function main(): Promise<void> {
	const { readHead, readGate } = mergeGroupReads({
		apiUrl: process.env.GITHUB_API_URL ?? "https://api.github.com",
		repository: process.env.GITHUB_REPOSITORY ?? "",
		token: process.env.GITHUB_TOKEN ?? "",
		fetch,
	});
	const check = await checkCheckout({
		cwd: process.cwd(),
		ref: process.env.GITHUB_REF ?? "",
		base: process.env.MERGE_GROUP_BASE_SHA ?? "",
		readHead,
		readGate,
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
