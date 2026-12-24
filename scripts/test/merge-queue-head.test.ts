import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { github, REPOSITORY, report } from "../ci/merge-queue-head.mts";
import { asObject, type JsonObject, parseJson } from "../ci/runner-routing.mts";
import { recover, target } from "../ops/recover-queue-head.mts";

const since = "2026-12-20T05:58:00Z";
const now = Date.parse(since) + 600_000;
const sha = "b".repeat(40);
const group = "c".repeat(40);
const pullRequest = { id: "PR_1", number: 6293, headRefOid: sha };
const entry = {
	id: "MQE_1",
	position: 1,
	state: "AWAITING_CHECKS",
	enqueuedAt: since,
	headCommit: { oid: group },
	pullRequest,
};
const later = {
	...entry,
	id: "MQE_2",
	position: 2,
	pullRequest: { ...pullRequest, id: "PR_2", number: 6294 },
};
const env = { GITHUB_REPOSITORY: REPOSITORY, GITHUB_TOKEN: "fixture" };
const args = ["--pr=6293", `--head=${sha}`, "--entry=MQE_1"];
const apply = { pr: 6293, sha, id: entry.id, apply: true };
const queue = (nodes: JsonObject[] = [later, entry], more = false) => ({
	data: {
		repository: {
			mergeQueue: {
				entries: {
					nodes,
					totalCount: nodes.length,
					pageInfo: { hasNextPage: more },
				},
			},
		},
	},
});
const run = {
	event: "merge_group",
	id: 91,
	head_branch: `gh-readonly-queue/main/pr-6293-${sha}`,
	created_at: since,
	head_sha: group,
};
const runs = (...records: JsonObject[]) => ({
	workflow_runs: records,
	total_count: records.length,
});
const check = (
	overrides: JsonObject = {},
	access: JsonObject = { viewerPermission: "ADMIN" },
) => ({
	data: {
		repository: {
			pullRequest: {
				...pullRequest,
				state: "OPEN",
				baseRefName: "main",
				isDraft: false,
				stack: null,
				viewerCanUpdate: true,
				isMergeQueueEnabled: true,
				headRef: { target: { oid: sha } },
				mergeQueueEntry: entry,
				timelineItems: { nodes: [], pageInfo: { hasNextPage: false } },
				...overrides,
			},
			...access,
		},
	},
});
const removed = {
	data: { dequeuePullRequest: { mergeQueueEntry: { id: entry.id } } },
};
const added = {
	data: {
		enqueuePullRequest: { mergeQueueEntry: { id: "MQE_3", pullRequest } },
	},
};
const denied = { errors: [{ message: "private failure" }] };
const stable = [queue(), runs(), queue(), runs()];

function fixture(...answers: (JsonObject | number)[]) {
	const calls: {
		url: string;
		method: string;
		body: JsonObject | undefined;
		redirect: string | undefined;
	}[] = [];
	const send: typeof fetch = async (url, init) => {
		calls.push({
			url: String(url),
			method: init?.method ?? "GET",
			body: asObject(parseJson(String(init?.body))),
			redirect: init?.redirect,
		});
		const answer = answers.shift();
		if (answer === undefined) throw new Error("Unexpected request");
		if (answer === 403) return new Response("private failure", { status: 403 });
		return Response.json(answer);
	};
	return { calls, send, client: github("fixture", send) };
}

describe("observing the main queue", () => {
	it("keeps existing job permissions and leaves recovery out of Actions", () => {
		const workflow = readFileSync(
			new URL(
				"../../.github/workflows/merge-queue-reaper.yml",
				import.meta.url,
			),
			"utf8",
		);
		assert.match(
			workflow,
			/permissions:\n {2}actions: write\n {2}checks: read\n {2}contents: read\n {2}issues: read\n {2}pull-requests: read\n\n/u,
		);
		assert.doesNotMatch(
			workflow,
			/recover-queue-head|issues: write|pull-requests: write|--apply/u,
		);
		assert.match(workflow, /^ {12}scripts\/ci\/merge-queue-head\.mts$/mu);
		assert.match(
			workflow,
			/^ {8}run: node scripts\/ci\/merge-queue-head\.mts$/mu,
		);
		const code = readFileSync(
			new URL("../ci/merge-queue-head.mts", import.meta.url),
			"utf8",
		);
		assert.doesNotMatch(
			code,
			/mutation |enqueuePullRequest|dequeuePullRequest|recover-queue-head/u,
		);
	});
	it("only queries and lists runs, even on a dispatch with cancellation enabled", async () => {
		const api = fixture(...stable);
		const line = await report(
			{ ...env, MERGE_QUEUE_REAPER_DRY_RUN: "false" },
			api.send,
			now,
		);
		assert.match(line, /^::warning .*#6293 .*MQE_1/u);
		assert.ok(line.includes(sha) && line.includes(since));
		assert.equal(api.calls.length, 4);
		for (const [index, call] of api.calls.entries()) {
			assert.equal(call.redirect, "error");
			if (index % 2 === 0) {
				assert.equal(call.url, "https://api.github.com/graphql");
				assert.equal(call.method, "POST");
				assert.match(
					String(call.body?.query),
					/^query QueueHead .*mergeQueue\(branch: "main"\)/su,
				);
			} else {
				assert.equal(call.method, "GET");
				const url = new URL(call.url);
				assert.equal(url.pathname, `/repos/${REPOSITORY}/actions/runs`);
				assert.equal(url.searchParams.get("event"), "merge_group");
				assert.equal(url.searchParams.get("created"), `>=${since}`);
			}
		}
	});
	it("does not consult GitHub for a fork or absent token", async () => {
		const api = fixture();
		for (const settings of [{}, { ...env, GITHUB_REPOSITORY: "fork/HoBo" }])
			assert.match(await report(settings, api.send, now), /unavailable/u);
		assert.equal(api.calls.length, 0);
	});
	it("does not check for runs before the ten minute mark or on an empty queue", async () => {
		for (const [answer, expected] of [
			[queue(), /recent/u],
			[queue([]), /empty/u],
		] as const) {
			const api = fixture(answer);
			assert.match(await report(env, api.send, now - 1), expected);
			assert.equal(api.calls.length, 1);
		}
	});
	it("ignores older runs and similar PR numbers, but respects a group shared with a different PR", async () => {
		const other = {
			...run,
			head_branch: `gh-readonly-queue/main/pr-62930-${sha}`,
		};
		const old = { ...run, id: 92, created_at: "2026-12-20T05:57:59Z" };
		const unrelated = runs(old, { ...other, head_sha: "e".repeat(40) });
		assert.match(
			await report(
				env,
				fixture(queue(), unrelated, queue(), unrelated).send,
				now,
			),
			/^::warning/u,
		);
		assert.match(
			await report(env, fixture(queue(), runs(other)).send, now),
			/run found/u,
		);
	});
	it("treats partial, malformed or failed responses as inconclusive without logging their bodies", async () => {
		for (const answers of [
			[403],
			[{ ...queue(), ...denied }],
			[queue([entry, later], true)],
			[queue([entry, entry])],
			[queue([later])],
			[queue([{ ...entry, id: "bad\nid" }])],
			[queue(), { ...runs(), total_count: 2 }],
			[queue(), runs({ ...run, head_sha: null })],
			[queue(), runs(), queue(), 403],
		]) {
			const line = await report(env, fixture(...answers).send, now);
			assert.match(line, /^merge-queue-head: no conclusion: \S/u);
			assert.doesNotMatch(line, /private failure/u);
			const api = fixture(...answers);
			assert.equal((await recover(api.client, apply, now)).ok, false);
			assert.equal(api.calls.length, answers.length);
		}
	});
});

describe("one explicit local recovery", () => {
	it("requires an exact PR, full SHA and entry in a terminal outside CI and defaults to preview", () => {
		assert.deepEqual(target(args, true, {}), { ...apply, apply: false });
		assert.deepEqual(target([...args, "--apply"], true, {}), apply);
		assert.equal(target(args, false, {}), undefined);
		for (const settings of [{ CI: "true" }, { GITHUB_ACTIONS: "true" }])
			assert.equal(target([...args, "--apply"], true, settings), undefined);
		for (const invalid of [
			[],
			args.slice(0, 2),
			["--pr=6293", "--head=bbb", "--entry=MQE_1"],
			[...args, "--force"],
			[...args, "--apply", "--apply"],
		])
			assert.equal(target(invalid, true, {}), undefined);
	});
	it("declines stale targets and reads the branch, permission and recent removals before a preview", async () => {
		for (const change of [{ pr: 6294 }, { sha: group }, { id: "MQE_2" }]) {
			const api = fixture(...stable);
			assert.equal(
				(await recover(api.client, { ...apply, ...change }, now)).ok,
				false,
			);
			assert.equal(api.calls.length, 4);
		}
		const api = fixture(...stable, check());
		assert.match(
			(await recover(api.client, { ...apply, apply: false }, now)).message,
			/preview/u,
		);
		assert.equal(api.calls.length, 5);
		assert.deepEqual(api.calls[4]?.body?.variables, {
			pr: 6293,
			since: "2026-12-20T05:08:00.000Z",
		});
		assert.match(
			String(api.calls[4]?.body?.query),
			/REMOVED_FROM_MERGE_QUEUE_EVENT/u,
		);
	});
	it("does not recover if the entry or commit changes between reads, or a run appears", async () => {
		for (const next of [
			[],
			[{ ...entry, id: "MQE_3" }],
			[{ ...entry, enqueuedAt: "2026-12-20T05:57:00Z" }],
			[{ ...entry, pullRequest: { ...pullRequest, headRefOid: group } }],
			[{ ...entry, headCommit: null }],
			[{ ...later, position: 1 }],
		]) {
			const api = fixture(queue(), runs(), queue(next));
			assert.equal((await recover(api.client, apply, now)).message, "changed");
			assert.equal(api.calls.length, 3);
		}
		for (const answers of [
			[queue(), runs(run)],
			[queue(), runs(), queue(), runs({ ...run, head_sha: sha })],
		]) {
			const api = fixture(...answers);
			assert.equal(
				(await recover(api.client, apply, now)).message,
				"run found",
			);
			assert.equal(api.calls.length, answers.length);
		}
	});
	it("refuses a draft, stack, moved branch, missing permission, recent removal or changed final entry", async () => {
		for (const change of [
			{ isDraft: true },
			{ stack: { id: "S" } },
			{ headRef: { target: { oid: group } } },
			{ viewerCanUpdate: false },
			{ isMergeQueueEnabled: false },
			{ timelineItems: { nodes: [{}], pageInfo: { hasNextPage: false } } },
			{ timelineItems: null },
			{ mergeQueueEntry: { ...entry, position: 2 } },
			{ baseRefName: "other" },
		]) {
			const api = fixture(...stable, check(change));
			assert.equal((await recover(api.client, apply, now)).ok, false);
			assert.equal(api.calls.length, 5);
		}
	});
	it("accepts queue access with auto-merge disabled and reads the queue-specific permission fields", async () => {
		for (const viewerPermission of ["WRITE", "MAINTAIN", "ADMIN"]) {
			const api = fixture(
				...stable,
				check({ viewerCanEnableAutoMerge: false }, { viewerPermission }),
				runs(),
				removed,
				added,
			);
			assert.equal((await recover(api.client, apply, now)).ok, true);
			const query = String(api.calls[4]?.body?.query);
			assert.match(query, /viewerPermission/u);
			assert.match(query, /viewerCanUpdate/u);
			assert.match(query, /isMergeQueueEnabled/u);
			assert.doesNotMatch(query, /viewerCanEnableAutoMerge/u);
			assert.equal(api.calls[5]?.method, "GET");
			assert.ok(api.calls[5]?.url.includes("/actions/runs?"));
		}
	});
	it("stops before removal on insufficient, missing or malformed queue access", async () => {
		const valid = check().data.repository.pullRequest;
		const { viewerCanUpdate, isMergeQueueEnabled, ...rest } = valid;
		const missingUpdate = { ...rest, isMergeQueueEnabled };
		const missingQueue = { ...rest, viewerCanUpdate };
		for (const answer of [
			check({ viewerCanEnableAutoMerge: true }, { viewerPermission: "READ" }),
			check({}, { viewerPermission: "TRIAGE" }),
			check({}, { viewerPermission: "OTHER" }),
			check({}, { viewerPermission: null }),
			check({}, {}),
			check({ viewerCanUpdate: "true" }),
			check({ isMergeQueueEnabled: null }),
			check({}, { viewerPermission: "ADMIN", pullRequest: missingUpdate }),
			check({}, { viewerPermission: "ADMIN", pullRequest: missingQueue }),
		]) {
			const api = fixture(...stable, answer);
			const result = await recover(api.client, apply, now);
			assert.equal(result.ok, false);
			assert.equal(result.message, "requeue permission unconfirmed");
			assert.equal(api.calls.length, 5);
		}
	});
	it("stops on a run appearing or incomplete evidence at the final read before removal", async () => {
		for (const last of [runs(run), 403, { ...runs(), total_count: 1 }]) {
			const api = fixture(...stable, check(), last);
			const result = await recover(api.client, apply, now);
			assert.equal(result.ok, false);
			assert.match(result.message, /run found|incomplete GitHub evidence/u);
			assert.equal(api.calls.length, 6);
			assert.equal(api.calls[5]?.method, "GET");
		}
	});
	it("dequeues the identified PR once and requeues only its expected SHA", async () => {
		const api = fixture(...stable, check(), runs(), removed, added);
		assert.equal((await recover(api.client, apply, now)).ok, true);
		assert.equal(api.calls.length, 8);
		assert.match(
			String(api.calls[6]?.body?.query),
			/dequeuePullRequest\(input: \{id: \$id\}\)/u,
		);
		assert.deepEqual(api.calls[6]?.body?.variables, { id: pullRequest.id });
		assert.match(String(api.calls[7]?.body?.query), /expectedHeadOid: \$head/u);
		assert.deepEqual(api.calls[7]?.body?.variables, {
			id: pullRequest.id,
			head: sha,
		});
	});
	it("stops after uncertain writes and distinguishes a confirmed dequeue", async () => {
		for (const reply of [
			denied,
			403,
			{ data: { dequeuePullRequest: { mergeQueueEntry: { id: "other" } } } },
		]) {
			const api = fixture(...stable, check(), runs(), reply);
			assert.match(
				(await recover(api.client, apply, now)).message,
				/dequeue unconfirmed/u,
			);
			assert.equal(api.calls.length, 7);
		}
		for (const reply of [
			denied,
			403,
			{ data: { enqueuePullRequest: { mergeQueueEntry: null } } },
		]) {
			const api = fixture(...stable, check(), runs(), removed, reply);
			const result = await recover(api.client, apply, now);
			assert.equal(result.ok, false);
			assert.match(result.message, /dequeued, requeue unconfirmed/u);
			assert.equal(api.calls.length, 8);
		}
	});
});
