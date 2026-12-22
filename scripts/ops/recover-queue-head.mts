#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import {
	type Entry,
	github,
	hasRun,
	inspect,
	queueEntry,
	REPOSITORY,
	sameEntry,
} from "../ci/merge-queue-head.mts";
import { asObject, asText } from "../ci/runner-routing.mts";

const CHECK = `query RecoveryCheck($pr: Int!, $since: DateTime!) {
  repository(owner: "Hobo-Labs", name: "HoBo") {
    viewerPermission
    pullRequest(number: $pr) {
      id number state baseRefName headRefOid headRef { target { oid } }
      isDraft viewerCanUpdate isMergeQueueEnabled stack { id }
      timelineItems(first: 1, since: $since, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes { __typename } pageInfo { hasNextPage }
      }
      mergeQueueEntry {
        id position enqueuedAt state headCommit { oid }
        pullRequest { id number headRefOid }
      }
    }
  }
}`;
const REMOVE = `mutation RemoveHead($id: ID!) {
  dequeuePullRequest(input: {id: $id}) { mergeQueueEntry { id } }
}`;
const REQUEUE = `mutation RequeueHead($id: ID!, $head: GitObjectID!) {
  enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head}) {
    mergeQueueEntry { id pullRequest { id headRefOid } }
  }
}`;

export function target(
	args: readonly string[],
	terminal: boolean,
	env: NodeJS.ProcessEnv,
) {
	const [pull, head, entry, apply] = args;
	const pr = Number(/^--pr=([1-9]\d*)$/u.exec(pull ?? "")?.[1]);
	const sha = /^--head=([0-9a-f]{40})$/u.exec(head ?? "")?.[1];
	const id = /^--entry=([a-zA-Z0-9_=-]+)$/u.exec(entry ?? "")?.[1];
	if (
		!terminal ||
		env.CI !== undefined ||
		env.GITHUB_ACTIONS !== undefined ||
		!Number.isSafeInteger(pr) ||
		!sha ||
		!id ||
		(args.length !== 3 && !(args.length === 4 && apply === "--apply"))
	)
		return;
	return { pr, sha, id, apply: apply === "--apply" };
}
type Target = NonNullable<ReturnType<typeof target>>;
type Client = ReturnType<typeof github>;

async function refusal(client: Client, entry: Entry, now: number) {
	const data = await client.graph(CHECK, {
		pr: entry.pr,
		since: new Date(now - 60 * 60_000).toISOString(),
	});
	const repository = asObject(data.repository);
	const pull = asObject(repository?.pullRequest);
	const tip = asObject(asObject(pull?.headRef)?.target)?.oid;
	const current = asObject(pull?.mergeQueueEntry);
	if (
		!pull ||
		pull.id !== entry.pullId ||
		pull.number !== entry.pr ||
		pull.state !== "OPEN" ||
		pull.isDraft !== false ||
		pull.baseRefName !== "main" ||
		pull.headRefOid !== entry.head ||
		tip !== entry.head ||
		!current ||
		!sameEntry(entry, queueEntry(current))
	)
		return "PR or queue entry changed";
	if (
		pull.stack !== null ||
		!["QUEUED", "AWAITING_CHECKS"].includes(entry.state)
	)
		return "stacked PR or ineligible queue state";
	if (
		!["WRITE", "MAINTAIN", "ADMIN"].includes(
			asText(repository?.viewerPermission) ?? "",
		) ||
		pull.isMergeQueueEnabled !== true ||
		pull.viewerCanUpdate !== true
	)
		return "requeue permission unconfirmed";
	const history = asObject(pull.timelineItems);
	const removals = history?.nodes;
	if (
		!Array.isArray(removals) ||
		removals.length !== 0 ||
		asObject(history?.pageInfo)?.hasNextPage !== false
	)
		return "removal within the hour or unknown history";
}

export async function recover(client: Client, requested: Target, now: number) {
	let uncertain = "incomplete GitHub evidence, no recovery attempted";
	try {
		const { entry, reason: skipped } = await inspect(client, now);
		if (!entry) return { ok: false, message: skipped };
		if (
			requested.pr !== entry.pr ||
			requested.sha !== entry.head ||
			requested.id !== entry.id
		)
			return {
				ok: false,
				message: "requested PR, commit or entry differs from the queue head",
			};
		const reason = await refusal(client, entry, now);
		if (reason) return { ok: false, message: reason };
		if (!requested.apply)
			return { ok: true, message: "preview only, eligible for one recovery" };
		if (await hasRun(client, entry)) return { ok: false, message: "run found" };
		uncertain =
			"dequeue unconfirmed, inspect the queue before taking any further action";
		const removed = await client.graph(REMOVE, { id: entry.pullId });
		if (
			asObject(asObject(removed.dequeuePullRequest)?.mergeQueueEntry)?.id !==
			entry.id
		)
			return { ok: false, message: uncertain };
		uncertain =
			"dequeued, requeue unconfirmed, PR may be outside the queue. Check GitHub now";
		const added = await client.graph(REQUEUE, {
			id: entry.pullId,
			head: entry.head,
		});
		const next = asObject(asObject(added.enqueuePullRequest)?.mergeQueueEntry);
		const pull = asObject(next?.pullRequest);
		if (
			!asText(next?.id) ||
			next?.id === entry.id ||
			pull?.id !== entry.pullId ||
			pull.headRefOid !== entry.head
		)
			return { ok: false, message: uncertain };
		return {
			ok: true,
			message: "requeued at the requested commit. Verify the new run in GitHub",
		};
	} catch {
		return { ok: false, message: uncertain };
	}
}

async function main() {
	const requested = target(
		process.argv.slice(2),
		Boolean(process.stdin.isTTY && process.stderr.isTTY),
		process.env,
	);
	if (!requested) {
		console.error(
			"Use a local terminal outside CI: node scripts/ops/recover-queue-head.mts --pr=N --head=SHA --entry=ID [--apply]",
		);
		return 2;
	}
	const { createCdOwnerSessions } = await import(
		"../../apps/cli/dist/cd-release-session.js"
	);
	const { githubAppReader } = await import(
		"../../apps/cli/dist/ci-github-app.js"
	);
	const cwd = process.cwd();
	const sessions = createCdOwnerSessions({ cwd, env: process.env });
	try {
		if ((await sessions.establish(cwd, "cd")).status !== "established")
			throw new Error("Owner session unavailable");
		const app = githubAppReader({
			credentials: sessions.credentials(cwd, "cd"),
			repository: REPOSITORY,
			fetch,
			scope: "hobo ci recover-queue-head",
		});
		const result = await recover(
			github(await app.token()),
			requested,
			Date.now(),
		);
		console.log(`#${requested.pr} at ${requested.sha}: ${result.message}`);
		return result.ok ? 0 : 1;
	} finally {
		await sessions.close();
	}
}
const script = process.argv[1];
if (script && import.meta.url === pathToFileURL(script).href)
	process.exitCode = await main().catch(() => {
		console.error(
			"Check the built HoBo CLI, owner session, App installation and live queue state.",
		);
		return 1;
	});
