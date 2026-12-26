#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import type { GithubWrite } from "./ci-health.mts";
import {
	asNumber,
	asObject,
	asText,
	type JsonObject,
	parseJson,
} from "./runner-routing.mts";

export const REPOSITORY = "Hobo-Labs/HoBo";
const HEAD = `query QueueHead {
  repository(owner: "Hobo-Labs", name: "HoBo") {
    mergeQueue(branch: "main") {
      entries(first: 100) {
        totalCount pageInfo { hasNextPage }
        nodes {
          id position enqueuedAt state headCommit { oid }
          pullRequest { id number headRefOid }
        }
      }
    }
  }
}`;

const GRAPH_READ: GithubWrite = { method: "POST", writes: "nothing" };

export function github(token: string, send: typeof fetch = fetch) {
	const headers = {
		authorization: `Bearer ${token}`,
		accept: "application/vnd.github+json",
		"content-type": "application/json",
	};
	async function read(path: string, body?: string) {
		const response = await send(`https://api.github.com/${path}`, {
			headers,
			redirect: "error",
			signal: AbortSignal.timeout(5_000),
			...(body === undefined
				? { method: "GET" }
				: { method: GRAPH_READ.method, body }),
		});
		if (response.status !== 200)
			throw new Error(`GitHub answered ${response.status}`);
		const doc = asObject(parseJson(await response.text()));
		if (!doc || doc.errors !== undefined)
			throw new Error("Incomplete GitHub response");
		return doc;
	}
	return {
		async graph(query: string, variables: JsonObject = {}) {
			const doc = await read("graphql", JSON.stringify({ query, variables }));
			const data = asObject(doc.data);
			if (!data) throw new Error("Missing graph data");
			return data;
		},
		runs(since: string) {
			const params = new URLSearchParams({
				event: "merge_group",
				created: `>=${since}`,
				per_page: "100",
			});
			return read(`repos/${REPOSITORY}/actions/runs?${params}`);
		},
	};
}

type Client = ReturnType<typeof github>;
const oid = /^[a-f0-9]{40}$/u;

export function queueEntry(entry: JsonObject | undefined) {
	const pull = asObject(entry?.pullRequest);
	const id = asText(entry?.id);
	const position = asNumber(entry?.position);
	const since = asText(entry?.enqueuedAt);
	const state = asText(entry?.state);
	const group = asText(asObject(entry?.headCommit)?.oid);
	const pr = asNumber(pull?.number);
	const pullId = asText(pull?.id);
	const head = asText(pull?.headRefOid);
	if (
		!id ||
		!/^[a-zA-Z0-9_=-]+$/u.test(id) ||
		position === undefined ||
		!Number.isSafeInteger(position) ||
		!since ||
		!Number.isFinite(Date.parse(since)) ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(since) ||
		!state ||
		(entry?.headCommit !== null && (!group || !oid.test(group))) ||
		!pr ||
		!Number.isSafeInteger(pr) ||
		pr < 1 ||
		!pullId ||
		!head ||
		!oid.test(head)
	)
		throw new Error("Incomplete queue entry");
	return { id, position, since, state, group, pr, pullId, head };
}
export type Entry = ReturnType<typeof queueEntry>;

async function queueHead(client: Client) {
	const data = await client.graph(HEAD);
	const queue = asObject(asObject(data.repository)?.mergeQueue);
	const entries = asObject(queue?.entries);
	const nodes = entries?.nodes;
	if (
		!Array.isArray(nodes) ||
		nodes.length !== entries?.totalCount ||
		nodes.length > 100 ||
		asObject(entries?.pageInfo)?.hasNextPage !== false
	)
		throw new Error("Incomplete queue");
	const ordered = nodes
		.map((node) => queueEntry(asObject(node)))
		.sort((a, b) => a.position - b.position);
	const first = ordered[0];
	if (
		first &&
		((first.position !== 0 && first.position !== 1) ||
			ordered.some((item, index) => item.position !== first.position + index) ||
			new Set(ordered.map((item) => item.pr)).size !== nodes.length ||
			new Set(ordered.map((item) => item.pullId)).size !== nodes.length ||
			new Set(ordered.map((item) => item.id)).size !== nodes.length)
	)
		throw new Error("Inconsistent queue");
	return first;
}

export async function hasRun(client: Client, entry: Entry) {
	const result = await client.runs(entry.since);
	const runs = result.workflow_runs;
	if (
		!Array.isArray(runs) ||
		runs.length !== result.total_count ||
		runs.length > 100
	)
		throw new Error("Incomplete merge-group history");
	const seen = new Set<number>();
	for (const record of runs) {
		const run = asObject(record);
		const id = asNumber(run?.id);
		const branch = asText(run?.head_branch);
		const sha = asText(run?.head_sha);
		const time = Date.parse(asText(run?.created_at) ?? "");
		if (
			!id ||
			!Number.isSafeInteger(id) ||
			id < 1 ||
			seen.has(id) ||
			run?.event !== "merge_group" ||
			!branch ||
			!/^gh-readonly-queue\/.+\/pr-[1-9]\d*-[0-9a-f]+$/u.test(branch) ||
			!sha ||
			!oid.test(sha) ||
			!Number.isFinite(time)
		)
			throw new Error("Invalid merge-group run");
		seen.add(id);
		if (
			time >= Date.parse(entry.since) &&
			(branch.startsWith(`gh-readonly-queue/main/pr-${entry.pr}-`) ||
				sha === entry.group)
		)
			return true;
	}
	return false;
}

export function sameEntry(a: Entry, b: Entry) {
	return (
		a.id === b.id &&
		a.position === b.position &&
		a.since === b.since &&
		a.state === b.state &&
		a.group === b.group &&
		a.pr === b.pr &&
		a.pullId === b.pullId &&
		a.head === b.head
	);
}

export async function inspect(client: Client, now: number) {
	const first = await queueHead(client);
	if (!first) return { reason: "empty" };
	if (now - Date.parse(first.since) < 10 * 60_000) return { reason: "recent" };
	if (await hasRun(client, first)) return { reason: "run found" };
	const current = await queueHead(client);
	if (!current || !sameEntry(first, current)) return { reason: "changed" };
	if (await hasRun(client, current)) return { reason: "run found" };
	return { entry: current };
}

export async function report(
	env: NodeJS.ProcessEnv,
	send: typeof fetch,
	now: number,
) {
	if (env.GITHUB_REPOSITORY !== REPOSITORY || !env.GITHUB_TOKEN)
		return "merge-queue-head: repository or job token unavailable";
	try {
		const { entry: result, reason } = await inspect(
			github(env.GITHUB_TOKEN, send),
			now,
		);
		if (!result) return `merge-queue-head: ${reason}`;
		return `::warning title=Merge queue head without a run::#${result.pr} at ${result.head} entered main's queue at ${result.since}. No merge-group run found for entry ${result.id}. Check scripts/ci/README.md before recovery.`;
	} catch (error) {
		return `merge-queue-head: no conclusion: ${error instanceof Error ? error.message : "unknown failure"}`;
	}
}
const script = process.argv[1];
if (script && import.meta.url === pathToFileURL(script).href)
	console.log(await report(process.env, fetch, Date.now()));
