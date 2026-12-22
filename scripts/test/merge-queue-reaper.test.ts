import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	entryLeft,
	MIN_AGE_MS,
	main,
	parseRemovals,
	parseRunsPage,
	type QueueRun,
	queuedPull,
	reapCandidates,
	shouldDryRun,
} from "../ci/merge-queue-reaper.mts";

import { SKIPPED_REQUEST_RUN_TITLE } from "../ci/reroute-stranded.mts";

const NOW = Date.parse("2026-11-28T15:40:00Z");
const live =
	"gh-readonly-queue/main/pr-3324-3474ceb3c8de5f01e3f2462c194a6aa90d207973";
const gone =
	"gh-readonly-queue/main/pr-3330-8763f74c0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const run = (id: number, branch: string, createdAt: string): QueueRun => ({
	id,
	branch,
	createdAt,
	workflow: "HoBo CI Fabric",
});

describe("orphaned merge-group runs", () => {
	it("considers every queue-branch run old enough, whatever the ref listing says", () => {
		const candidates = reapCandidates(
			[
				run(1, gone, "2026-11-28T08:00:33Z"),
				run(2, live, "2026-11-28T15:27:21Z"),
				run(3, "main", "2026-11-28T08:00:00Z"),
			],
			NOW,
		);
		assert.deepEqual(
			candidates.map((found) => found.id),
			[1, 2],
		);
	});

	it("leaves a run younger than the minimum age, whose branch may still be appearing", () => {
		const young = new Date(NOW - MIN_AGE_MS + 1000).toISOString();
		assert.deepEqual(reapCandidates([run(4, gone, young)], NOW), []);
		const old = new Date(NOW - MIN_AGE_MS).toISOString();
		assert.equal(reapCandidates([run(5, gone, old)], NOW).length, 1);
	});

	it("keeps a run whose creation time cannot be read", () => {
		assert.deepEqual(reapCandidates([run(6, gone, "soon")], NOW), []);
	});

	it("reads merge-group runs, ignoring anything else", () => {
		assert.deepEqual(
			parseRunsPage({
				workflow_runs: [
					{
						id: 7,
						event: "merge_group",
						head_branch: gone,
						created_at: "2026-11-28T08:00:33Z",
						name: "HoBo CI Fabric",
					},
					{ id: 8, event: "push", head_branch: "main", created_at: "x" },
					{ id: "9", event: "merge_group" },
				],
			}),
			[run(7, gone, "2026-11-28T08:00:33Z")],
		);
		assert.deepEqual(parseRunsPage(null), []);
	});

	it("is a dry run unless told otherwise", () => {
		assert.equal(shouldDryRun(undefined), true);
		assert.equal(shouldDryRun("true"), true);
		assert.equal(shouldDryRun("false"), false);
	});
});

describe("the reaper run", () => {
	const fakeApi =
		(cancelled: string[]): typeof fetch =>
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (init?.method === "POST") {
				cancelled.push(url);
				return new Response("", { status: 202 });
			}
			if (url.endsWith("/pulls/3324")) return Response.json({ state: "open" });
			if (url.endsWith("/pulls/3330"))
				return Response.json({ state: "closed" });
			if (url.includes("/issues/")) return Response.json([]);
			if (url.includes("status=queued&") && url.endsWith("page=1"))
				return Response.json({
					workflow_runs: [
						{
							id: 11,
							event: "merge_group",
							head_branch: gone,
							created_at: "2026-11-28T08:00:33Z",
							name: "HoBo CI Fabric",
						},
						{
							id: 12,
							event: "merge_group",
							head_branch: live,
							created_at: "2026-11-28T15:27:21Z",
							name: "HoBo CI Fabric",
						},
					],
				});
			return Response.json({ workflow_runs: [] });
		};
	const env = (dryRun: string) => ({
		GITHUB_TOKEN: "token",
		GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
		MERGE_QUEUE_REAPER_DRY_RUN: dryRun,
	});

	it("cancels the orphaned run and not the live one", async () => {
		const cancelled: string[] = [];
		const lines: string[] = [];
		const code = await main(env("false"), fakeApi(cancelled), NOW, (line) =>
			lines.push(line),
		);
		assert.equal(code, 0);
		assert.deepEqual(cancelled, [
			"https://api.github.com/repos/Hobo-Labs/HoBo/actions/runs/11/force-cancel",
		]);
		assert.match(
			lines.find((line) => line.startsWith("merge-queue-reaper:")) ?? "",
			/2 pending merge-group run\(s\), 1 orphaned$/,
		);
		assert.ok(
			lines.includes(
				`keeping run 12 on ${live}: #3324 is still in the merge queue`,
			),
		);
	});

	it("cancels nothing in a dry run", async () => {
		const cancelled: string[] = [];
		const code = await main(env("true"), fakeApi(cancelled), NOW, () => {});
		assert.equal(code, 0);
		assert.deepEqual(cancelled, []);
	});

	it("refuses to run without a token or repository", async () => {
		assert.equal(await main({}, fakeApi([]), NOW, () => {}), 2);
	});
});

describe("the reaper workflow", () => {
	it("skips a Fabric request before allocating a runner unless it requests a merge group", () => {
		const workflow = readFileSync(
			join(
				import.meta.dirname,
				"../../.github/workflows/merge-queue-reaper.yml",
			),
			"utf8",
		);
		assert.ok(
			workflow.includes(
				`run-name: \${{ github.event_name == 'workflow_run' && github.event.action == 'requested' && github.event.workflow_run.event != 'merge_group' && '${SKIPPED_REQUEST_RUN_TITLE}' || '' }}`,
			),
		);
		assert.match(
			workflow,
			/^ {2}recovery:\n {4}if: github\.event_name != 'workflow_run' \|\| github\.event\.action != 'requested' \|\| github\.event\.workflow_run\.event == 'merge_group'$/mu,
		);
	});

	const workflow = readFileSync(
		join(import.meta.dirname, "../../.github/workflows/merge-queue-reaper.yml"),
		"utf8",
	);
	it("coalesces compatible Fabric wakeups before allocating one GitHub-hosted runner", () => {
		assert.match(
			workflow,
			/^concurrency:\n {2}group: >-\n(?: {4,}.+\n)+ {2}cancel-in-progress: false$/mu,
		);
		assert.match(
			workflow,
			/'ci-queue-recovery-orphans' \|\| 'ci-queue-recovery-reroute'\) \|\|\n +format\('ci-queue-recovery-run-\{0\}', github\.run_id\)/u,
		);
		assert.equal([...workflow.matchAll(/^ {4}runs-on:/gmu)].length, 1);
		assert.doesNotMatch(workflow, /^ {4}with:/mu);
		assert.match(
			workflow,
			/^ {4}concurrency:\n {6}group: ci-queue-recovery-mutations\n {6}queue: max$/mu,
		);
	});
	it("runs every five minutes and after each merge-group CI Fabric run, on GitHub with actions: write and read access to check annotations and the queued pull requests", () => {
		assert.match(workflow, /cron: "\*\/5 \* \* \* \*"/);
		assert.match(
			workflow,
			/ {2}workflow_run:\n {4}workflows: \["HoBo CI Fabric"\]\n {4}types: \[requested, completed\]\n/,
		);
		assert.doesNotMatch(workflow, /relayrunner|^ {4}needs:/mu);
		assert.match(workflow, /^ {4}runs-on: ubuntu-latest$/mu);
		assert.match(
			workflow,
			/ {6}- name: Cancel merge-group runs whose entry left the queue\n {8}if: github\.event_name != 'workflow_run' \|\| \(github\.event\.action == 'completed' && github\.event\.workflow_run\.event == 'merge_group'\)/u,
		);
		assert.match(
			workflow,
			/ {6}- name: Cancel and re-run .+\n {8}if: \$\{\{ !cancelled\(\) && steps\.checkout\.outcome == 'success' && steps\.setup-node\.outcome == 'success' \}\}/u,
		);
		assert.match(
			workflow,
			/permissions:\n {2}actions: write\n {2}checks: read\n {2}contents: read\n {2}issues: read\n {2}pull-requests: read\n/,
		);
		assert.match(workflow, /run: node scripts\/ci\/merge-queue-reaper\.mts/);
		assert.match(
			workflow,
			/MERGE_QUEUE_REAPER_DRY_RUN: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.dry-run \|\| 'false' \}\}/,
		);
	});
});

describe("a run whose queue branch the ref listing misses", () => {
	const branch =
		"gh-readonly-queue/main/pr-6094-794f1e2cfa0c52376fc5e3f21b8417a71597cac2";
	const queued = run(50580818394, branch, "2026-12-20T04:27:15Z");
	const still = { open: true, removedAt: [], groupRunsAt: [] };

	it("reads the pull request number from the queue branch", () => {
		assert.equal(queuedPull(branch), 6094);
		assert.equal(queuedPull("gh-readonly-queue/main/odd"), undefined);
	});

	it("keeps it while the pull request is open, never removed and has no newer group run", () => {
		assert.equal(entryLeft(queued, still), false);
		assert.equal(
			entryLeft(queued, {
				...still,
				removedAt: ["2026-12-20T03:44:51Z"],
				groupRunsAt: ["2026-12-20T04:01:45Z"],
			}),
			false,
		);
	});

	it("cancels it once the entry left: closed, removed after the run started, or regrouped", () => {
		assert.equal(entryLeft(queued, { ...still, open: false }), true);
		assert.equal(
			entryLeft(queued, { ...still, removedAt: ["2026-12-20T05:14:46Z"] }),
			true,
		);
		assert.equal(
			entryLeft(queued, { ...still, groupRunsAt: ["2026-12-20T04:40:00Z"] }),
			true,
		);
	});

	it("reads removals from the issue events", () => {
		assert.deepEqual(
			parseRemovals([
				{ event: "added_to_merge_queue", created_at: "2026-12-20T04:01:45Z" },
				{
					event: "removed_from_merge_queue",
					created_at: "2026-12-20T05:14:46Z",
				},
			]),
			["2026-12-20T05:14:46Z"],
		);
	});

	it("cancels a run on a stale queue ref whose pull request left the queue", async () => {
		const stale =
			"gh-readonly-queue/main/pr-3621-3dffcd1adb0000000000000000000000000000";
		const cancelled: string[] = [];
		const fetcher: typeof fetch = async (input, init) => {
			const url = String(input);
			if (init?.method === "POST") {
				cancelled.push(url);
				return new Response("", { status: 202 });
			}
			if (url.includes("/git/matching-refs/"))
				return Response.json([{ ref: `refs/heads/${stale}` }]);
			if (url.endsWith("/pulls/3621"))
				return Response.json({ state: "closed" });
			if (url.includes("/issues/3621/events")) return Response.json([]);
			if (url.includes("status=queued&") && url.endsWith("page=1"))
				return Response.json({
					workflow_runs: [
						{
							id: 3621,
							event: "merge_group",
							head_branch: stale,
							created_at: "2026-12-07T10:00:00Z",
							name: "HoBo CI Fabric",
						},
					],
				});
			return Response.json({ workflow_runs: [] });
		};
		const code = await main(
			{
				GITHUB_TOKEN: "token",
				GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
				MERGE_QUEUE_REAPER_DRY_RUN: "false",
			},
			fetcher,
			Date.parse("2026-12-20T07:12:00Z"),
			() => undefined,
		);
		assert.equal(code, 0);
		assert.deepEqual(cancelled, [
			"https://api.github.com/repos/Hobo-Labs/HoBo/actions/runs/3621/force-cancel",
		]);
	});

	it("replays 04:32Z on 2026-12-20: a live entry missing from the ref listing keeps its run", async () => {
		const cancelled: string[] = [];
		const lines: string[] = [];
		const fetcher: typeof fetch = async (input, init) => {
			const url = String(input);
			if (init?.method === "POST") {
				cancelled.push(url);
				return new Response("", { status: 202 });
			}
			if (url.endsWith("/pulls/6094")) return Response.json({ state: "open" });
			if (url.includes("/issues/6094/events"))
				return Response.json([
					{ event: "added_to_merge_queue", created_at: "2026-12-20T04:01:45Z" },
				]);
			if (url.includes("status=in_progress&") && url.endsWith("page=1"))
				return Response.json({
					workflow_runs: [
						{
							id: 50580818394,
							event: "merge_group",
							head_branch: branch,
							created_at: "2026-12-20T04:27:15Z",
							name: "HoBo CI Fabric",
						},
					],
				});
			return Response.json({ workflow_runs: [] });
		};
		const code = await main(
			{
				GITHUB_TOKEN: "token",
				GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
				MERGE_QUEUE_REAPER_DRY_RUN: "false",
			},
			fetcher,
			Date.parse("2026-12-20T04:32:15Z"),
			(line) => lines.push(line),
		);
		assert.equal(code, 0);
		assert.deepEqual(cancelled, []);
		assert.ok(
			lines.some((line) => line.includes("#6094 is still in the merge queue")),
			lines.join("\n"),
		);
	});
});
