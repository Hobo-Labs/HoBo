#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { GithubThrottled, githubThrottle } from "#hobo/ci-core/stranded-sweep";
import { THROTTLED_TITLE } from "./github-allowance.mts";

export type QueueRun = Readonly<{
	id: number;
	branch: string;
	createdAt: string;
	workflow: string;
}>;

export const QUEUE_BRANCH_PREFIX = "gh-readonly-queue/";
export const MIN_AGE_MS = 120_000;
const PENDING_STATUSES = ["queued", "in_progress", "waiting", "pending"];

type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| JsonObject;
interface JsonObject {
	readonly [key: string]: JsonValue;
}

const tagOf = Object.prototype.toString;
function isObject(value: JsonValue | undefined): value is JsonObject {
	return tagOf.call(value) === "[object Object]";
}
function isText(value: JsonValue | undefined): value is string {
	return tagOf.call(value) === "[object String]";
}
function isNumber(value: JsonValue | undefined): value is number {
	return tagOf.call(value) === "[object Number]";
}

export function parseRunsPage(page: JsonValue | undefined): QueueRun[] {
	if (!isObject(page) || !Array.isArray(page.workflow_runs)) return [];
	const runs: QueueRun[] = [];
	for (const run of page.workflow_runs) {
		if (
			!isObject(run) ||
			!isNumber(run.id) ||
			run.event !== "merge_group" ||
			!isText(run.head_branch) ||
			!isText(run.created_at)
		)
			continue;
		runs.push({
			id: run.id,
			branch: run.head_branch,
			createdAt: run.created_at,
			workflow: isText(run.name) ? run.name : "",
		});
	}
	return runs;
}

export function reapCandidates(
	runs: readonly QueueRun[],
	nowMs: number,
): QueueRun[] {
	return queueRuns(runs).filter(
		(run) => nowMs - Date.parse(run.createdAt) >= MIN_AGE_MS,
	);
}

function queueRuns(runs: readonly QueueRun[]): QueueRun[] {
	return runs.filter(
		(run) =>
			run.branch.startsWith(QUEUE_BRANCH_PREFIX) &&
			Number.isFinite(Date.parse(run.createdAt)),
	);
}

export function untilOldEnough(
	runs: readonly QueueRun[],
	nowMs: number,
): number {
	const youngest = Math.max(...runs.map((run) => Date.parse(run.createdAt)));
	return Math.min(Math.max(youngest + MIN_AGE_MS - nowMs, 0), MIN_AGE_MS);
}

export type EntryFacts = Readonly<{
	open: boolean;
	removedAt: readonly string[];
	groupRunsAt: readonly string[];
}>;

export function queuedPull(branch: string): number | undefined {
	const match = /\/pr-(\d+)-[0-9a-f]+$/u.exec(branch);
	return match?.[1] ? Number(match[1]) : undefined;
}

export function entryLeft(run: QueueRun, facts: EntryFacts): boolean {
	const started = Date.parse(run.createdAt);
	const after = (iso: string) => Date.parse(iso) > started;
	return (
		!facts.open || facts.removedAt.some(after) || facts.groupRunsAt.some(after)
	);
}

export function parseRemovals(page: JsonValue | undefined): string[] {
	if (!Array.isArray(page)) return [];
	return page.flatMap((event) =>
		isObject(event) &&
		event.event === "removed_from_merge_queue" &&
		isText(event.created_at)
			? [event.created_at]
			: [],
	);
}

export function parsePullNumbers(page: JsonValue | undefined): Set<number> {
	if (!Array.isArray(page)) return new Set();
	return new Set(
		page.flatMap((pull) =>
			isObject(pull) && isNumber(pull.number) ? [pull.number] : [],
		),
	);
}

export function shouldDryRun(value: string | undefined): boolean {
	return value !== "false";
}

type Fetch = typeof fetch;

async function getJson(
	fetcher: Fetch,
	url: string,
	token: string,
): Promise<JsonValue | undefined> {
	const response = await fetcher(url, {
		headers: {
			accept: "application/vnd.github+json",
			authorization: `Bearer ${token}`,
			"x-github-api-version": "2022-11-28",
		},
	});
	if (!response.ok) {
		const throttle = githubThrottle(
			response.status,
			response.headers,
			await response.text(),
		);
		throw throttle
			? new GithubThrottled(url, response.status, throttle)
			: new Error(`${url} answered ${response.status}`);
	}
	const parsed: JsonValue = JSON.parse(await response.text());
	return parsed;
}

export async function main(
	env: NodeJS.ProcessEnv = process.env,
	fetcher: Fetch = fetch,
	nowMs: number = Date.now(),
	log: (line: string) => void = (line) => console.log(line),
	sleep: (ms: number) => Promise<void> = (ms) => delay(ms),
): Promise<number> {
	try {
		return await reap(env, fetcher, nowMs, log, sleep);
	} catch (error) {
		if (!(error instanceof GithubThrottled)) throw error;
		log(
			`::error title=${THROTTLED_TITLE}::merge-queue-reaper: ${error.message}; no run was cancelled, and the next pass checks every pending run again`,
		);
		return 1;
	}
}

async function reap(
	env: NodeJS.ProcessEnv,
	fetcher: Fetch,
	nowMs: number,
	log: (line: string) => void,
	sleep: (ms: number) => Promise<void>,
): Promise<number> {
	const token = env.GITHUB_TOKEN ?? "";
	const repository = env.GITHUB_REPOSITORY ?? "";
	const api = (env.GITHUB_API_URL ?? "https://api.github.com").replace(
		/\/$/u,
		"",
	);
	if (!token || !/^[\w.-]+\/[\w.-]+$/u.test(repository)) {
		log("merge-queue-reaper: GITHUB_TOKEN and GITHUB_REPOSITORY are required");
		return 2;
	}
	const dryRun = shouldDryRun(env.MERGE_QUEUE_REAPER_DRY_RUN);
	const runs: QueueRun[] = [];
	for (const status of PENDING_STATUSES) {
		for (let page = 1; page <= 10; page += 1) {
			const found = parseRunsPage(
				await getJson(
					fetcher,
					`${api}/repos/${repository}/actions/runs?event=merge_group&status=${status}&per_page=100&page=${page}`,
					token,
				),
			);
			runs.push(...found);
			if (found.length < 100) break;
		}
	}
	const unique = [...new Map(runs.map((run) => [run.id, run])).values()];
	const recent = parseRunsPage(
		await getJson(
			fetcher,
			`${api}/repos/${repository}/actions/runs?event=merge_group&per_page=100`,
			token,
		),
	);
	const orphans: QueueRun[] = [];
	const undecided: { run: QueueRun; pull: number; groupRunsAt: string[] }[] =
		[];
	for (const run of queueRuns(unique)) {
		const pull = queuedPull(run.branch);
		const groupRunsAt = [...unique, ...recent]
			.filter(
				(other) => other.id !== run.id && queuedPull(other.branch) === pull,
			)
			.map((other) => other.createdAt);
		if (
			pull === undefined ||
			entryLeft(run, { open: true, removedAt: [], groupRunsAt })
		)
			orphans.push(run);
		else undecided.push({ run, pull, groupRunsAt });
	}
	const openPulls =
		undecided.length > 0
			? parsePullNumbers(
					await getJson(
						fetcher,
						`${api}/repos/${repository}/pulls?state=open&per_page=100`,
						token,
					),
				)
			: new Set<number>();
	const isOpen = async (pull: number) => {
		if (openPulls.has(pull)) return true;
		const state = await getJson(
			fetcher,
			`${api}/repos/${repository}/pulls/${pull}`,
			token,
		);
		return isObject(state) && state.state === "open";
	};
	for (const { run, pull, groupRunsAt } of undecided) {
		const open = await isOpen(pull);
		const removedAt: string[] = [];
		for (let page = 1; page <= 10; page += 1) {
			const events = await getJson(
				fetcher,
				`${api}/repos/${repository}/issues/${pull}/events?per_page=100&page=${page}`,
				token,
			);
			removedAt.push(...parseRemovals(events));
			if (!Array.isArray(events) || events.length < 100) break;
		}
		if (entryLeft(run, { open, removedAt, groupRunsAt })) orphans.push(run);
		else
			log(
				`keeping run ${run.id} on ${run.branch}: #${pull} is still in the merge queue`,
			);
	}
	log(
		`merge-queue-reaper: ${unique.length} pending merge-group run(s), ${orphans.length} orphaned${dryRun ? " (dry run)" : ""}`,
	);
	for (const run of orphans)
		log(`orphaned run ${run.id} (${run.workflow}) on ${run.branch}`);
	if (dryRun) return 0;
	let failed = 0;
	const forceCancel = async (run: QueueRun) => {
		const response = await fetcher(
			`${api}/repos/${repository}/actions/runs/${run.id}/force-cancel`,
			{
				method: "POST",
				headers: {
					accept: "application/vnd.github+json",
					authorization: `Bearer ${token}`,
					"x-github-api-version": "2022-11-28",
				},
			},
		);
		if (!response.ok && response.status !== 409) {
			failed += 1;
			log(`cancel ${run.id} answered ${response.status}`);
		}
	};
	const oldEnough = reapCandidates(orphans, nowMs);
	for (const run of oldEnough) await forceCancel(run);
	const young = orphans.filter((run) => !oldEnough.includes(run));
	if (young.length > 0) {
		const waitMs = untilOldEnough(young, nowMs);
		log(
			`waiting ${Math.ceil(waitMs / 1000)} s for ${young.length} orphaned run(s) to reach the minimum age`,
		);
		await sleep(waitMs);
		for (const run of reapCandidates(young, nowMs + waitMs))
			await forceCancel(run);
	}
	return failed > 0 ? 1 : 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	process.exitCode = await main();
}
