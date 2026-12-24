import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	conditionHolds,
	type ExprValue,
	substituteExpressions,
} from "../ci/attested-jobs.mts";
import {
	entryLeft,
	MIN_AGE_MS,
	main,
	parseRemovals,
	parseRunsPage,
	type QueueRun,
	queuedPull,
	RATE_LIMIT_BUDGET_MS,
	RATE_LIMIT_MIN_WAIT_MS,
	RATE_LIMIT_WAIT_MS,
	reapCandidates,
	shouldDryRun,
} from "../ci/merge-queue-reaper.mts";

import { SKIPPED_REQUEST_RUN_TITLE } from "../ci/reroute-stranded.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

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
		const code = await main(
			env("false"),
			fakeApi(cancelled),
			() => NOW,
			(line) => lines.push(line),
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
		const code = await main(
			env("true"),
			fakeApi(cancelled),
			() => NOW,
			() => {},
		);
		assert.equal(code, 0);
		assert.deepEqual(cancelled, []);
	});

	const throughOutage = async (
		outageMs: number,
		refuse: (nowMs: number) => Response,
	) => {
		const cancelled: string[] = [];
		const waits: number[] = [];
		const lines: string[] = [];
		const waited = () => waits.reduce((sum, ms) => sum + ms, 0);
		const api = fakeApi(cancelled);
		const outcome = await main(
			env("false"),
			async (input, init) =>
				waited() < outageMs ? refuse(NOW + waited()) : api(input, init),
			() => NOW + waited(),
			(line) => lines.push(line),
			async (ms) => {
				waits.push(ms);
			},
		).catch((error: Error) => error.message);
		return { outcome, cancelled: cancelled.length, waits, lines };
	};
	const secondaryLimit = () =>
		Response.json(
			{ message: "You have exceeded a secondary rate limit." },
			{ status: 403, headers: { "x-ratelimit-remaining": "900" } },
		);

	it("waits out a rate limit and then cancels the orphan", async () => {
		const reset = (nowMs: number) =>
			Response.json(
				{},
				{
					status: 403,
					headers: {
						"x-ratelimit-remaining": "0",
						"x-ratelimit-reset": String(nowMs / 1000 + 45),
					},
				},
			);
		for (const [refuse, waits] of [
			[secondaryLimit, [RATE_LIMIT_WAIT_MS]],
			[() => new Response("", { status: 429 }), [RATE_LIMIT_WAIT_MS]],
			[
				() =>
					new Response("", { status: 403, headers: { "retry-after": "20" } }),
				[20_000, 20_000],
			],
			[
				() =>
					new Response("", { status: 429, headers: { "retry-after": "0" } }),
				[RATE_LIMIT_MIN_WAIT_MS, RATE_LIMIT_MIN_WAIT_MS],
			],
			[reset, [45_000]],
		] as const) {
			const result = await throughOutage(30_000, refuse);
			assert.equal(result.outcome, 0);
			assert.equal(result.cancelled, 1);
			assert.deepEqual(result.waits, waits);
			assert.match(
				result.lines[0] ?? "",
				/answered 4\d\d \(.*reading again in/u,
			);
		}
	});

	it("counts the time its reads take against the wait", async () => {
		let now = NOW;
		const waits: number[] = [];
		const resetMs = NOW + 110_000;
		const cancelled: string[] = [];
		const api = fakeApi(cancelled);
		let reads = 0;
		const code = await main(
			env("false"),
			async (input, init) => {
				now += 5_000;
				reads += 1;
				return reads > 6 && now < resetMs
					? new Response("", {
							status: 403,
							headers: {
								"x-ratelimit-remaining": "0",
								"x-ratelimit-reset": String(resetMs / 1000),
							},
						})
					: api(input, init);
			},
			() => now,
			() => undefined,
			async (ms) => {
				waits.push(ms);
				now += ms;
			},
		);
		assert.equal(code, 0);
		assert.deepEqual(waits, [75_000]);
		assert.equal(cancelled.length, 1);
	});

	it("names the limit it gave up on, cancelling nothing", async () => {
		for (const [refuse, waits, reason] of [
			[
				secondaryLimit,
				[RATE_LIMIT_WAIT_MS, RATE_LIMIT_WAIT_MS],
				/secondary rate limit refused the request \(900 of unknown requests left\); no run was cancelled/u,
			],
			[
				() =>
					Response.json(
						{ message: "API rate limit exceeded for installation." },
						{ status: 403 },
					),
				[RATE_LIMIT_WAIT_MS, RATE_LIMIT_WAIT_MS],
				/allowance is spent \(unknown of unknown requests left\); no run was cancelled/u,
			],
			[
				() =>
					new Response("", { status: 429, headers: { "retry-after": "600" } }),
				[],
				/retry after 600/u,
			],
		] as const) {
			const result = await throughOutage(Number.POSITIVE_INFINITY, refuse);
			assert.equal(result.outcome, 1);
			assert.deepEqual(result.waits, waits);
			assert.equal(result.cancelled, 0);
			const last = result.lines.at(-1) ?? "";
			assert.match(
				last,
				/^::error title=hobo-ci-recovery-throttled::merge-queue-reaper: /u,
			);
			assert.match(last, reason);
		}
	});

	it("fails at once, without blaming a rate limit, when waiting cannot help", async () => {
		for (const refuse of [
			() => new Response("", { status: 502 }),
			() => new Response("", { status: 401 }),
			() =>
				Response.json(
					{ message: "Resource not accessible by integration" },
					{ status: 403, headers: { "x-ratelimit-remaining": "900" } },
				),
		]) {
			const result = await throughOutage(Number.POSITIVE_INFINITY, refuse);
			assert.match(String(result.outcome), /answered [45]\d\d \(/u);
			assert.deepEqual(result.waits, []);
			assert.deepEqual(result.lines, []);
		}
	});

	it("fits both of its waits inside the step's time limit", () => {
		const minutes =
			/timeout-minutes: (\d+)\n(?: {8}.*\n)*? {8}run: node scripts\/ci\/merge-queue-reaper\.mts/u.exec(
				readFileSync(
					join(
						import.meta.dirname,
						"../../.github/workflows/merge-queue-reaper.yml",
					),
					"utf8",
				),
			)?.[1];
		assert.equal(minutes, "6");
		assert.ok(
			Number(minutes) * 60_000 >= RATE_LIMIT_BUDGET_MS + MIN_AGE_MS + 120_000,
		);
	});

	it("refuses to run without a token or repository", async () => {
		assert.equal(
			await main(
				{},
				fakeApi([]),
				() => NOW,
				() => {},
			),
			2,
		);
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
			() => Date.parse("2026-12-20T07:12:00Z"),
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
			() => Date.parse("2026-12-20T04:32:15Z"),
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

describe("the reaper workflow against the QueueRecovery model", () => {
	const root = join(import.meta.dirname, "../..");
	const workflow = readFileSync(
		join(root, ".github/workflows/merge-queue-reaper.yml"),
		"utf8",
	);
	const model = readFileSync(
		join(
			root,
			".agents/skills/verify-ci-queue-recovery/models/QueueRecovery.cfg",
		),
		"utf8",
	);
	type Wakeup = Readonly<{ event: string; action: string; source: string }>;
	const wakeups = {
		requested: [
			{ event: "workflow_run", action: "requested", source: "merge_group" },
		],
		completed: [
			{ event: "workflow_run", action: "completed", source: "merge_group" },
		],
		other: ["pull_request", "push"].map((source) => ({
			event: "workflow_run",
			action: "completed",
			source,
		})),
	} satisfies Record<string, readonly Wakeup[]>;
	type StepSource = Readonly<{ run?: string; if?: string | boolean }>;
	const condition = (value: StepSource["if"]) =>
		value === undefined ? undefined : String(value);
	const contextOf =
		(wakeup: Wakeup, runId: number) =>
		(path: string): ExprValue => {
			const value = new Map<string, ExprValue>([
				["github.event_name", wakeup.event],
				["github.event.action", wakeup.action],
				["github.event.workflow_run.event", wakeup.source],
				["github.run_id", runId],
			]).get(path);
			if (value === undefined) throw new Error(`no value for ${path}`);
			return value;
		};
	const single = <T>(values: readonly T[], what: string): T => {
		const [value, ...others] = [...new Set(values)];
		assert.ok(value !== undefined && others.length === 0, what);
		return value;
	};

	function recovery(source: string) {
		const document = JSON.parse(JSON.stringify(workflowDocument(source)));
		const job = document.jobs.recovery;
		const steps: readonly StepSource[] = job.steps;
		const reap = single(
			steps.filter((step) =>
				step.run?.includes("scripts/ci/merge-queue-reaper.mts"),
			),
			"one step cancels orphans",
		);
		return {
			cancelsInProgress: document.concurrency["cancel-in-progress"],
			chain: (wakeup: Wakeup, runId = 1) =>
				substituteExpressions(
					document.concurrency.group,
					contextOf(wakeup, runId),
				),
			allocates: (wakeup: Wakeup) =>
				conditionHolds(condition(job.if), contextOf(wakeup, 1)),
			reaps: (wakeup: Wakeup) =>
				conditionHolds(condition(reap.if), contextOf(wakeup, 1)),
		};
	}

	function modelConstants(source: string) {
		const { chain, reaps } = recovery(source);
		const chainOf = (name: keyof typeof wakeups) =>
			single(
				wakeups[name].map((wakeup) => chain(wakeup)),
				name,
			);
		return {
			RequestedChain: `"${chainOf("requested")}"`,
			CompletedChain: `"${chainOf("completed")}"`,
			OtherChain: `"${chainOf("other")}"`,
			ReapingWakeups: `{${Object.entries(wakeups)
				.filter(([, sources]) => sources.every(reaps))
				.map(([name]) => `"${name}"`)
				.join(", ")}}`,
		};
	}

	it("gives the checked model the workflow's own chains and orphan passes", () => {
		for (const [name, value] of Object.entries(modelConstants(workflow)))
			assert.ok(
				model.includes(`    ${name} = ${value}\n`),
				`${name} is ${value} in the workflow, not in QueueRecovery.cfg`,
			);
	});

	it("starts a pass for every modelled wakeup and never lets a skipped request displace one", () => {
		const { allocates, cancelsInProgress, chain } = recovery(workflow);
		const modelled = Object.values(wakeups).flat();
		assert.ok(modelled.every(allocates));
		assert.equal(cancelsInProgress, false);
		const chains = new Set(modelled.map((wakeup) => chain(wakeup)));
		for (const source of ["pull_request", "push"]) {
			const skipped = { event: "workflow_run", action: "requested", source };
			assert.equal(allocates(skipped), false);
			assert.ok(!chains.has(chain(skipped)));
			assert.notEqual(chain(skipped, 1), chain(skipped, 2));
		}
	});

	it("reads the workflow before HOBO-1261 as the design the model refutes", () => {
		const before = workflow
			.replace(
				"'ci-queue-recovery' ||",
				"(github.event.action == 'completed' && github.event.workflow_run.event == 'merge_group' && 'ci-queue-recovery-orphans' || 'ci-queue-recovery-reroute') ||",
			)
			.replace(
				"- name: Cancel merge-group runs whose entry left the queue\n",
				"- name: Cancel merge-group runs whose entry left the queue\n        if: github.event_name != 'workflow_run' || (github.event.action == 'completed' && github.event.workflow_run.event == 'merge_group')\n",
			);
		assert.deepEqual(modelConstants(before), {
			RequestedChain: '"ci-queue-recovery-reroute"',
			CompletedChain: '"ci-queue-recovery-orphans"',
			OtherChain: '"ci-queue-recovery-reroute"',
			ReapingWakeups: '{"completed"}',
		});
	});

	it("waits for a young orphan to reach the minimum age, as WaitsForAge says", async () => {
		assert.ok(model.includes("    WaitsForAge = TRUE\n"));
		const events: string[] = [];
		const started = NOW - 30_000;
		const fabric = (id: number, base: string, createdAtMs: number) => ({
			id,
			event: "merge_group",
			head_branch: `gh-readonly-queue/main/pr-6842-${base.repeat(40)}`,
			created_at: new Date(createdAtMs).toISOString(),
			name: "HoBo CI Fabric",
		});
		const fetcher: typeof fetch = async (input, init) => {
			const url = String(input);
			if (init?.method === "POST") {
				events.push(`cancel ${/runs\/(\d+)\//u.exec(url)?.[1]}`);
				return new Response("", { status: 202 });
			}
			if (url.includes("/pulls?state=open"))
				return Response.json([{ number: 6842 }]);
			if (url.includes("/issues/6842/events")) return Response.json([]);
			if (url.includes("status=queued&"))
				return Response.json({
					workflow_runs: [
						fabric(1, "a", started - MIN_AGE_MS),
						fabric(2, "b", started),
						fabric(3, "c", started + 20_000),
					],
				});
			assert.doesNotMatch(url, /\/pulls\/6842$/u);
			return Response.json({ workflow_runs: [] });
		};
		const code = await main(
			{
				GITHUB_TOKEN: "token",
				GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
				MERGE_QUEUE_REAPER_DRY_RUN: "false",
			},
			fetcher,
			() => NOW,
			() => undefined,
			async (ms) => {
				events.push(`wait ${ms}`);
			},
		);
		assert.equal(code, 0);
		assert.deepEqual(events, [
			"cancel 1",
			`wait ${MIN_AGE_MS - 30_000}`,
			"cancel 2",
		]);
	});
});
