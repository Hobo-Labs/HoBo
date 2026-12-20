#!/usr/bin/env node
import { pathToFileURL } from "node:url";

export const STUCK_AFTER_MS = 10 * 60_000;
export const RECOVERY_WINDOW_MS = 60 * 60_000;
export const RECOVERY_HEADING = "Merge queue head recovery:";
export const ESCALATION_HEADING = "Merge queue head recovery stopped:";
export const ISSUE_LABEL = "ci-health";
export const ISSUE_TITLE = "[ci-health] Merge queue head without a run";
const BOT_LOGIN = "github-actions[bot]";
const QUEUE_BRANCH = "main";
const RUN_PAGES = 3;
const PAGE_SIZE = 100;

export type QueueEntry = Readonly<{
	position: number;
	enqueuedAt: string;
	pullId: string;
	number: number;
	headOid: string;
	canEnqueue: boolean;
}>;

export type Outcome = "ok" | "forbidden" | "failed";

export type BotComment = Readonly<{ body: string; createdAt: string }>;

export interface QueueClient {
	entries(): Promise<readonly QueueEntry[]>;
	hasRunSince(pull: number, since: string): Promise<boolean>;
	botComments(pull: number): Promise<readonly BotComment[]>;
	dequeue(pullId: string): Promise<Outcome>;
	enqueue(pullId: string, headOid: string): Promise<Outcome>;
	comment(pull: number, body: string): Promise<Outcome>;
	escalate(title: string, body: string): Promise<Outcome>;
}

export type Result =
	| "empty"
	| "fresh"
	| "running"
	| "changed"
	| "recovered"
	| "repeat"
	| "denied"
	| "failed"
	| "dry-run";

export function queueHead(
	entries: readonly QueueEntry[],
): QueueEntry | undefined {
	let head: QueueEntry | undefined;
	for (const entry of entries)
		if (head === undefined || entry.position < head.position) head = entry;
	return head;
}

export function recentCount(
	comments: readonly BotComment[],
	heading: string,
	nowMs: number,
): number {
	return comments.filter(
		(comment) =>
			comment.body.startsWith(heading) &&
			nowMs - Date.parse(comment.createdAt) < RECOVERY_WINDOW_MS,
	).length;
}

const minutes = (ms: number) => Math.floor(ms / 60_000);

function stuckFor(head: QueueEntry, nowMs: number): string {
	return `#${head.number} has headed the merge queue for ${minutes(nowMs - Date.parse(head.enqueuedAt))} minutes at ${head.headOid.slice(0, 12)} with no merge-group run, so nothing behind it can build`;
}

async function escalate(
	client: QueueClient,
	head: QueueEntry,
	nowMs: number,
	reason: string,
	log: (line: string) => void,
): Promise<void> {
	const body = `${stuckFor(head, nowMs)}. ${reason}`;
	log(`merge-queue-head: ${body}`);
	const comments = await client.botComments(head.number);
	if (recentCount(comments, ESCALATION_HEADING, nowMs) > 0) {
		log(`merge-queue-head: #${head.number} was escalated within the last hour`);
		return;
	}
	const issue = await client.escalate(
		ISSUE_TITLE,
		`${body}\n\nClose #${head.number} to take it out of the merge queue, then reopen it and queue it again with \`pnpm run stack:land -- --apply --pr=${head.number}\`.`,
	);
	if (issue !== "ok")
		log(`merge-queue-head: the ci-health issue answered ${issue}`);
	const posted = await client.comment(
		head.number,
		`${ESCALATION_HEADING} ${body} See the \`${ISSUE_TITLE}\` issue.`,
	);
	if (posted !== "ok")
		log(`merge-queue-head: the comment on #${head.number} answered ${posted}`);
}

export async function recoverQueueHead(
	client: QueueClient,
	nowMs: number,
	dryRun: boolean,
	log: (line: string) => void,
): Promise<Result> {
	const head = queueHead(await client.entries());
	if (head === undefined) {
		log("merge-queue-head: the merge queue is empty");
		return "empty";
	}
	if (nowMs - Date.parse(head.enqueuedAt) < STUCK_AFTER_MS) {
		log(
			`merge-queue-head: #${head.number} heads the queue since ${head.enqueuedAt}`,
		);
		return "fresh";
	}
	if (await client.hasRunSince(head.number, head.enqueuedAt)) {
		log(
			`merge-queue-head: #${head.number} heads the queue and has a merge-group run`,
		);
		return "running";
	}
	if (dryRun) {
		log(`merge-queue-head: ${stuckFor(head, nowMs)} (dry run)`);
		return "dry-run";
	}
	const comments = await client.botComments(head.number);
	if (recentCount(comments, RECOVERY_HEADING, nowMs) > 0) {
		await escalate(
			client,
			head,
			nowMs,
			"It was dequeued and queued again within the last hour, so it is not recovered again.",
			log,
		);
		return "repeat";
	}
	if (!head.canEnqueue) {
		await escalate(
			client,
			head,
			nowMs,
			"The workflow token may not queue pull requests, so it is not dequeued.",
			log,
		);
		return "denied";
	}
	const again = queueHead(await client.entries());
	if (
		again === undefined ||
		again.number !== head.number ||
		again.headOid !== head.headOid ||
		again.enqueuedAt !== head.enqueuedAt
	) {
		log(
			`merge-queue-head: the queue head changed from #${head.number} before recovery; nothing done`,
		);
		return "changed";
	}
	const dequeued = await client.dequeue(head.pullId);
	if (dequeued !== "ok") {
		await escalate(
			client,
			head,
			nowMs,
			`Dequeuing it answered ${dequeued}, so it was left in the queue.`,
			log,
		);
		return dequeued === "forbidden" ? "denied" : "failed";
	}
	const enqueued = await client.enqueue(head.pullId, head.headOid);
	if (enqueued !== "ok") {
		await escalate(
			client,
			head,
			nowMs,
			`It was dequeued, but queueing it again at ${head.headOid.slice(0, 12)} answered ${enqueued}, so it is out of the queue.`,
			log,
		);
		return enqueued === "forbidden" ? "denied" : "failed";
	}
	const posted = await client.comment(
		head.number,
		`${RECOVERY_HEADING} ${stuckFor(head, nowMs)}. This workflow dequeued it and queued it again at the same head, which makes the queue build it.`,
	);
	if (posted !== "ok")
		log(`merge-queue-head: the comment on #${head.number} answered ${posted}`);
	log(`merge-queue-head: dequeued #${head.number} and queued it again`);
	return "recovered";
}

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
function asObject(value: JsonValue | undefined): JsonObject | undefined {
	return isObject(value) ? value : undefined;
}
function asText(value: JsonValue | undefined): string | undefined {
	return tagOf.call(value) === "[object String]" ? String(value) : undefined;
}
function asNumber(value: JsonValue | undefined): number | undefined {
	return tagOf.call(value) === "[object Number]" ? Number(value) : undefined;
}
function asList(value: JsonValue | undefined): readonly JsonValue[] {
	return Array.isArray(value) ? value : [];
}

export function parseEntries(document: JsonValue | undefined): QueueEntry[] {
	const nodes = asList(
		asObject(
			asObject(
				asObject(asObject(asObject(document)?.data)?.repository)?.mergeQueue,
			)?.entries,
		)?.nodes,
	);
	return nodes.flatMap((node) => {
		const entry = asObject(node);
		const pull = asObject(entry?.pullRequest);
		const position = asNumber(entry?.position);
		const enqueuedAt = asText(entry?.enqueuedAt);
		const pullId = asText(pull?.id);
		const number = asNumber(pull?.number);
		const headOid = asText(pull?.headRefOid);
		if (
			position === undefined ||
			enqueuedAt === undefined ||
			pullId === undefined ||
			number === undefined ||
			headOid === undefined
		)
			return [];
		return [
			{
				position,
				enqueuedAt,
				pullId,
				number,
				headOid,
				canEnqueue: pull?.viewerCanEnableAutoMerge === true,
			},
		];
	});
}

export function graphqlOutcome(
	status: number,
	document: JsonValue | undefined,
): Outcome {
	if (status === 401 || status === 403) return "forbidden";
	if (status < 200 || status >= 300) return "failed";
	const errors = asList(asObject(document)?.errors);
	if (errors.length === 0) return "ok";
	return errors.some((error) => {
		const problem = asObject(error);
		return (
			asText(problem?.type) === "FORBIDDEN" ||
			/not accessible by integration|permission/iu.test(
				asText(problem?.message) ?? "",
			)
		);
	})
		? "forbidden"
		: "failed";
}

export function runsInclude(
	page: JsonValue | undefined,
	branchPrefix: string,
): boolean {
	return asList(asObject(page)?.workflow_runs).some((run) =>
		(asText(asObject(run)?.head_branch) ?? "").startsWith(branchPrefix),
	);
}

export function parseBotComments(page: JsonValue | undefined): BotComment[] {
	return asList(page).flatMap((entry) => {
		const comment = asObject(entry);
		const body = asText(comment?.body);
		const createdAt = asText(comment?.created_at);
		if (
			asText(asObject(comment?.user)?.login) !== BOT_LOGIN ||
			body === undefined ||
			createdAt === undefined
		)
			return [];
		return [{ body, createdAt }];
	});
}

export function shouldDryRun(value: string | undefined): boolean {
	return value !== "false";
}

const ENTRIES_QUERY = `query($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    mergeQueue(branch: $branch) {
      entries(first: 10) {
        nodes { position enqueuedAt pullRequest { id number headRefOid viewerCanEnableAutoMerge } }
      }
    }
  }
}`;
const DEQUEUE = `mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { clientMutationId } }`;
const ENQUEUE = `mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) { mergeQueueEntry { position } } }`;

type Fetch = typeof fetch;

export function gitHubClient(
	fetcher: Fetch,
	api: string,
	repository: string,
	token: string,
	branch: string,
): QueueClient {
	const [owner, name] = repository.split("/");
	const headers = {
		accept: "application/vnd.github+json",
		authorization: `Bearer ${token}`,
		"x-github-api-version": "2022-11-28",
	};
	const send = async (
		path: string,
		init: Readonly<{ method?: string; body?: string }> = {},
	): Promise<Readonly<{ status: number; document: JsonValue | undefined }>> => {
		const response = await fetcher(`${api}${path}`, { ...init, headers });
		const text = await response.text();
		let document: JsonValue | undefined;
		try {
			document = text ? JSON.parse(text) : undefined;
		} catch {
			document = undefined;
		}
		return { status: response.status, document };
	};
	const graphql = (query: string, variables: JsonObject) =>
		send("/graphql", {
			method: "POST",
			body: JSON.stringify({ query, variables }),
		});
	return {
		async entries() {
			const answer = await graphql(ENTRIES_QUERY, {
				owner: owner ?? "",
				name: name ?? "",
				branch,
			});
			const outcome = graphqlOutcome(answer.status, answer.document);
			if (outcome !== "ok")
				throw new Error(
					`reading the merge queue answered ${outcome} (${answer.status})`,
				);
			return parseEntries(answer.document);
		},
		async hasRunSince(pull, since) {
			const prefix = `gh-readonly-queue/${branch}/pr-${pull}-`;
			for (let page = 1; page <= RUN_PAGES; page += 1) {
				const answer = await send(
					`/repos/${repository}/actions/runs?event=merge_group&created=%3E%3D${encodeURIComponent(since)}&per_page=${PAGE_SIZE}&page=${page}`,
				);
				if (answer.status !== 200)
					throw new Error(`listing merge-group runs answered ${answer.status}`);
				if (runsInclude(answer.document, prefix)) return true;
				if (asList(asObject(answer.document)?.workflow_runs).length < PAGE_SIZE)
					return false;
			}
			return true;
		},
		async botComments(pull) {
			const answer = await send(
				`/repos/${repository}/issues/${pull}/comments?per_page=${PAGE_SIZE}&sort=created&direction=desc`,
			);
			return answer.status === 200 ? parseBotComments(answer.document) : [];
		},
		async dequeue(pullId) {
			const answer = await graphql(DEQUEUE, { id: pullId });
			return graphqlOutcome(answer.status, answer.document);
		},
		async enqueue(pullId, headOid) {
			const answer = await graphql(ENQUEUE, { id: pullId, head: headOid });
			return graphqlOutcome(answer.status, answer.document);
		},
		async comment(pull, body) {
			const answer = await send(
				`/repos/${repository}/issues/${pull}/comments`,
				{
					method: "POST",
					body: JSON.stringify({ body }),
				},
			);
			return graphqlOutcome(answer.status, undefined);
		},
		async escalate(title, body) {
			const open = await send(
				`/repos/${repository}/issues?labels=${ISSUE_LABEL}&state=open&per_page=${PAGE_SIZE}`,
			);
			const existing = asList(open.document)
				.map((issue) => asObject(issue))
				.find(
					(issue) =>
						asText(issue?.title) === title && issue?.pull_request === undefined,
				);
			const number = asNumber(existing?.number);
			const answer =
				number === undefined
					? await send(`/repos/${repository}/issues`, {
							method: "POST",
							body: JSON.stringify({ title, body, labels: [ISSUE_LABEL] }),
						})
					: await send(`/repos/${repository}/issues/${number}/comments`, {
							method: "POST",
							body: JSON.stringify({ body }),
						});
			return graphqlOutcome(answer.status, undefined);
		},
	};
}

export async function main(
	env: NodeJS.ProcessEnv = process.env,
	fetcher: Fetch = fetch,
	nowMs: number = Date.now(),
	log: (line: string) => void = (line) => console.log(line),
): Promise<number> {
	const token = env.GITHUB_TOKEN ?? "";
	const repository = env.GITHUB_REPOSITORY ?? "";
	const api = (env.GITHUB_API_URL ?? "https://api.github.com").replace(
		/\/$/u,
		"",
	);

	if (!token || !/^[\w.-]+\/[\w.-]+$/u.test(repository)) {
		log("merge-queue-head: GITHUB_TOKEN and GITHUB_REPOSITORY are required");
		return 2;
	}
	try {
		await recoverQueueHead(
			gitHubClient(fetcher, api, repository, token, QUEUE_BRANCH),
			nowMs,
			shouldDryRun(env.MERGE_QUEUE_HEAD_DRY_RUN),
			log,
		);
	} catch (error) {
		log(
			`merge-queue-head: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	process.exitCode = await main();
}
