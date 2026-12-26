import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import type { Http, JsonValue } from "../ci/ci-health.mts";
import {
	buildStacks,
	computeMetrics,
	decodeRecorded,
	distribution,
	evaluate,
	exportThresholds,
	landingTimes,
	type MergeFlowReport,
	type OpenPull,
	parseEnqueues,
	parseLandable,
	parseOpen,
	parseRemovals,
	parseRunRecords,
	queueDwellParts,
	queueStall,
	type Recorded,
	readRecorded,
	removalReason,
	renderReport,
	runlessEntries,
	signalM5,
	signalM6,
	syncIssues,
	THRESHOLDS_CUE,
	type Thresholds,
	withHostedJobs,
	withLandableSince,
} from "../ci/merge-flow-metrics.mts";

type OpenIssue = Readonly<{ number: number; title: string }>;
type GithubCall = Readonly<{ method: string; path: string; body: string }>;
type FakeGithub = Readonly<{ http: Http; calls: GithubCall[] }>;

const root = join(import.meta.dirname, "..", "..");
const cue = process.env.HOBO_CUE_BIN || "cue";

const thresholds: Thresholds = {
	windowHours: 24,
	minIntervalMinutes: 20,
	slowGapMinutes: 30,
	maxLandingGapMinutes: 60,
	maxStackLayers: 20,
	maxStackAgeHours: 6,
	maxQueueDwellP90Minutes: 60,
	maxRunlessEntryMinutes: 10,
	maxQueueStallMinutes: 30,
	maxHealthReportAgeHours: 48,
	maxRunnerWaitMinutes: 8,
};

const recorded = decodeRecorded(
	readFileSync(
		join(import.meta.dirname, "fixtures/merge-flow/2026-12-17-hobo.json.gz"),
	),
);

const end = "2026-12-17T12:00:00Z";
const minutesBefore = (minutes: number): string =>
	new Date(Date.parse(end) - minutes * 60_000).toISOString();

const empty: Recorded = {
	repository: "o/r",
	windowStart: minutesBefore(24 * 60),
	windowEnd: end,
	landed: [],
	open: [],
	removals: [],
	enqueues: [],
	runs: [],
	truncated: false,
};

const pull = (
	number: number,
	base: string,
	head: string,
	ageMinutes: number,
	draft = false,
): OpenPull => ({
	number,
	base,
	head,
	draft,
	createdAt: minutesBefore(ageMinutes),
});

describe("merge flow from the recorded 2026-12-17 window", () => {
	const report = evaluate(recorded, {
		thresholds,
		generatedAt: recorded.windowEnd,
		requests: 0,
		dryRun: true,
	});
	const metrics = report.metrics;

	it("measures landings, gaps, lead and queue time", () => {
		assert.ok(metrics);
		assert.equal(metrics.landings, 111);
		assert.equal(metrics.gaps.slowCount, 16);
		assert.equal(metrics.gaps.slowTotalMinutes, 610.3);
		assert.deepEqual(metrics.queueTime, {
			count: 106,
			medianMinutes: 6.5,
			p90Minutes: 12,
		});
		assert.equal(metrics.leadTime.medianMinutes, 2496.3);
		assert.deepEqual(metrics.removals, {
			merged: 106,
			folded: 123,
			evicted: 13,
			dequeued: 2,
		});
		assert.equal(metrics.ci.stackLayerRuns, 30);
	});

	it("finds the 305-layer stack and raises M1 only", () => {
		assert.equal(metrics?.stacks.deepest?.bottom, 4350);
		assert.equal(metrics?.stacks.deepest?.layers, 305);
		assert.equal(report.signals.M1.state, "breach");
		assert.equal(report.signals.M2.state, "clear");
		assert.equal(report.signals.M3.state, "clear");
		assert.equal(report.outcome, "breach");
		assert.match(renderReport(report), /\| M1 stack not draining \| breach \|/);
	});
});

describe("merge flow core", () => {
	it("takes nearest-rank percentiles", () => {
		assert.deepEqual(distribution([5, 1, 3, 2, 4]), {
			count: 5,
			medianMinutes: 3,
			p90Minutes: 5,
		});
		assert.deepEqual(distribution([]), {
			count: 0,
			medianMinutes: null,
			p90Minutes: null,
		});
	});

	it("chains stacks through head and base refs and ignores drafts for age", () => {
		const stacks = buildStacks(
			[
				pull(1, "main", "a", 30),
				pull(2, "a", "b", 600, true),
				pull(3, "b", "c", 20),
				pull(4, "b", "d", 10),
				pull(5, "main", "e", 5),
				pull(6, "gone", "f", 400),
			],
			end,
		);
		assert.deepEqual(
			stacks.map((stack) => [stack.bottom, stack.layers, stack.pulls]),
			[
				[1, 3, 4],
				[5, 1, 1],
				[6, 1, 1],
			],
		);
		assert.equal(stacks[0]?.oldestLayer, 1);
		assert.equal(stacks[0]?.oldestLayerAgeHours, 0.5);
	});

	it("treats a base shared by two open heads as an unknown parent", () => {
		const stacks = buildStacks(
			[
				pull(1, "main", "a", 30),
				pull(2, "release", "a", 20),
				pull(3, "a", "b", 10),
			],
			end,
		);
		assert.deepEqual(
			stacks.map((stack) => [stack.bottom, stack.layers, stack.pulls]),
			[
				[1, 1, 1],
				[2, 1, 1],
				[3, 1, 1],
			],
		);
	});

	it("survives a head/base cycle", () => {
		const stacks = buildStacks(
			[pull(1, "y", "x", 1), pull(2, "x", "y", 1)],
			end,
		);
		assert.deepEqual(stacks, []);
	});

	it("classifies queue removals", () => {
		const landed = new Set([1]);
		const at = minutesBefore(10);
		assert.equal(
			removalReason({ number: 1, at, byBot: true, mergedAt: at }, landed),
			"merged",
		);
		assert.equal(
			removalReason({ number: 2, at, byBot: true, mergedAt: at }, landed),
			"folded",
		);
		assert.equal(
			removalReason(
				{ number: 1, at, byBot: true, mergedAt: minutesBefore(0) },
				landed,
			),
			"evicted",
		);
		assert.equal(
			removalReason({ number: 3, at, byBot: false, mergedAt: null }, landed),
			"dequeued",
		);
	});

	it("raises M2 when nothing lands while an older ready PR targets main", () => {
		const stalled: Recorded = {
			...empty,
			landed: [
				{
					number: 9,
					createdAt: minutesBefore(300),
					mergedAt: minutesBefore(90),
					readyAt: null,
					queuedAt: null,
				},
			],
			open: [pull(10, "main", "h", 120), pull(11, "main", "i", 5)],
		};
		const metrics = computeMetrics(stalled, thresholds);
		assert.deepEqual(metrics.waitingOnMain, [10]);
		const report = evaluate(stalled, {
			thresholds,
			generatedAt: end,
			requests: 0,
			dryRun: true,
		});
		assert.equal(report.signals.M2.state, "breach");
		assert.equal(report.signals.M3.state, "unknown");
		const quiet = evaluate(
			{ ...stalled, open: [pull(11, "main", "i", 5)] },
			{ thresholds, generatedAt: end, requests: 0, dryRun: true },
		);
		assert.equal(quiet.signals.M2.state, "clear");
	});

	it("waits from when an old PR became ready or was retargeted to main before M2 counts it", () => {
		const waiting = (event: string, minutes: number) =>
			computeMetrics(
				{
					...empty,
					open: withLandableSince(
						[pull(10, "main", "h", 600)],
						parseLandable(
							[
								{
									event,
									created_at: minutesBefore(minutes),
									issue: { number: 10 },
								},
							],
							empty.windowStart,
							end,
						),
					),
				},
				thresholds,
			).waitingOnMain;
		for (const event of [
			"ready_for_review",
			"base_ref_changed",
			"automatic_base_change_succeeded",
		]) {
			assert.deepEqual(waiting(event, 60), []);
			assert.deepEqual(waiting(event, 61), [10]);
		}
		assert.deepEqual(waiting("labeled", 5), [10]);
	});

	it("splits queue dwell into wait before merge_group, CI and post-green gap", () => {
		const landed = {
			number: 1,
			createdAt: minutesBefore(200),
			readyAt: null,
			queuedAt: minutesBefore(100),
			mergedAt: minutesBefore(5),
		};
		const sample: Recorded = {
			...empty,
			landed: [landed],
			runs: [
				{
					event: "merge_group",
					conclusion: "success",
					branch: "gh-readonly-queue/main/pr-1-abc",
					createdAt: minutesBefore(30),
					completedAt: minutesBefore(10),
					baseRefs: ["main"],
				},
			],
		};
		assert.deepEqual(queueDwellParts(sample, landed), {
			wait: 70,
			ci: 20,
			after: 5,
		});
		const metrics = computeMetrics(sample, thresholds);
		assert.equal(metrics.queueDwell.waitBeforeRun.p90Minutes, 70);
		const m3 = evaluate(sample, {
			thresholds,
			generatedAt: end,
			requests: 0,
			dryRun: true,
		}).signals.M3;
		assert.match(
			m3.evidence[1] ?? "",
			/wait before first merge_group run p90 70 min/,
		);
	});

	it("raises M3 on a slow queue p90", () => {
		const slow: Recorded = {
			...empty,
			landed: [
				{
					number: 1,
					createdAt: minutesBefore(200),
					readyAt: null,
					queuedAt: minutesBefore(100),
					mergedAt: minutesBefore(5),
				},
			],
		};
		const report = evaluate(slow, {
			thresholds,
			generatedAt: end,
			requests: 0,
			dryRun: true,
		});
		assert.equal(report.signals.M3.state, "breach");
		assert.equal(report.metrics?.queueTime.p90Minutes, 95);
	});
});

describe("merge flow reads", () => {
	const start = minutesBefore(24 * 60);
	const event = (number: number, kind: string, minutes: number) => ({
		event: kind,
		created_at: minutesBefore(minutes),
		issue: { number },
	});
	const read = async (maxRequests: number) => {
		const paths: string[] = [];
		const http: Http = {
			token: "",
			requests: () => paths.length,
			allowance: () => undefined,
			raw: () => Promise.reject(new Error("no raw reads")),
			async github(path): Promise<JsonValue> {
				paths.push(path);
				if (path.includes("/pulls?state=open")) return [];
				if (path.includes("/pulls?state=closed"))
					return [
						{
							number: 1,
							created_at: minutesBefore(100),
							merged_at: minutesBefore(10),
							updated_at: minutesBefore(10),
						},
						{
							number: 2,
							created_at: minutesBefore(3000),
							merged_at: minutesBefore(20),
							updated_at: minutesBefore(20),
						},
					];
				if (path.includes("/issues/events?"))
					return [
						event(1, "added_to_merge_queue", 30),
						event(2, "added_to_merge_queue", 40),
						event(1, "ready_for_review", 60),
						event(1, "ready_for_review", 90),
						event(9, "labeled", 1500),
					];
				if (path.includes("/issues/2/events?"))
					return [
						event(2, "ready_for_review", 2000),
						event(2, "added_to_merge_queue", 40),
					];
				const from = /created=([^.]+\.\d+Z)/u.exec(path)?.[1] ?? "";
				return {
					workflow_runs: [{ event: "merge_group", created_at: from }],
				};
			},
		};
		return {
			paths,
			recorded: await readRecorded(http, "o/r", start, end, maxRequests),
		};
	};

	it("reads a landed pull request's own events only when the shared list does not reach back to its opening", async () => {
		const { paths, recorded } = await read(100);
		assert.deepEqual(
			recorded.landed.map(({ readyAt, queuedAt }) => [readyAt, queuedAt]),
			[
				[minutesBefore(90), minutesBefore(30)],
				[minutesBefore(2000), minutesBefore(40)],
			],
		);
		assert.deepEqual(
			paths.filter((path) => /\/issues\/\d+\/events/u.test(path)),
			["/repos/o/r/issues/2/events?per_page=100"],
		);
		assert.equal(recorded.truncated, false);
	});

	it("keeps the newest runs when the request cap cuts the reading short", async () => {
		const { recorded } = await read(6);
		assert.equal(recorded.truncated, true);
		assert.deepEqual(
			recorded.runs.map((run) => run.createdAt),
			[minutesBefore(30), minutesBefore(60)],
		);
	});
});

describe("merge flow adapter parsing", () => {
	it("reads ready and last queue entry before the merge", () => {
		const mergedAt = "2026-12-17T10:00:00Z";
		assert.deepEqual(
			landingTimes(
				[
					{ event: "ready_for_review", created_at: "2026-12-17T08:00:00Z" },
					{ event: "ready_for_review", created_at: "2026-12-17T08:30:00Z" },
					{ event: "added_to_merge_queue", created_at: "2026-12-17T09:00:00Z" },
					{ event: "added_to_merge_queue", created_at: "2026-12-17T09:40:00Z" },
					{ event: "added_to_merge_queue", created_at: "2026-12-17T11:00:00Z" },
				],
				mergedAt,
			),
			{ readyAt: "2026-12-17T08:00:00Z", queuedAt: "2026-12-17T09:40:00Z" },
		);
	});

	it("keeps fork heads out of same-repository stacks", () => {
		const page: JsonValue = [
			{
				number: 7,
				draft: true,
				created_at: end,
				base: { ref: "main" },
				head: { ref: "feature", repo: { full_name: "O/R" } },
			},
			{
				number: 8,
				created_at: end,
				base: { ref: "feature" },
				head: { ref: "next", repo: { full_name: "fork/r" } },
			},
		];
		assert.deepEqual(
			parseOpen(page, "o/r").map((entry) => [entry.head, entry.draft]),
			[
				["feature", true],
				["8:next", false],
			],
		);
	});

	it("reads queue removals, entries and run branches", () => {
		assert.deepEqual(
			parseEnqueues(
				[
					{
						event: "added_to_merge_queue",
						created_at: minutesBefore(3),
						issue: { number: 6 },
					},
					{
						event: "removed_from_merge_queue",
						created_at: minutesBefore(2),
						issue: { number: 6 },
					},
				],
				empty.windowStart,
				end,
			),
			[{ number: 6, at: minutesBefore(3) }],
		);
		assert.deepEqual(
			parseRemovals(
				[
					{
						event: "removed_from_merge_queue",
						created_at: minutesBefore(1),
						actor: { type: "Bot" },
						issue: { number: 4, pull_request: { merged_at: null } },
					},
					{
						event: "merged",
						created_at: minutesBefore(1),
						issue: { number: 5 },
					},
				],
				empty.windowStart,
				end,
			),
			[{ number: 4, at: minutesBefore(1), byBot: true, mergedAt: null }],
		);
		assert.deepEqual(
			parseRunRecords({
				workflow_runs: [
					{
						id: 7,
						event: "pull_request",
						conclusion: null,
						status: "queued",
						head_branch: "b",
						created_at: minutesBefore(1),
						updated_at: minutesBefore(0),
						pull_requests: [{ base: { ref: "a" } }],
					},
					{
						id: 8,
						event: "merge_group",
						conclusion: "success",
						status: "completed",
						head_branch: "q",
						created_at: minutesBefore(9),
						updated_at: minutesBefore(2),
					},
				],
			}),
			[
				{
					event: "pull_request",
					conclusion: "queued",
					baseRefs: ["a"],
					branch: "b",
					createdAt: minutesBefore(1),
					completedAt: undefined,
					activeId: 7,
				},
				{
					event: "merge_group",
					conclusion: "success",
					baseRefs: [],
					branch: "q",
					createdAt: minutesBefore(9),
					completedAt: minutesBefore(2),
					activeId: undefined,
				},
			],
		);
	});
});

describe("merge flow issues", () => {
	const breach = evaluate(recorded, {
		thresholds,
		generatedAt: recorded.windowEnd,
		requests: 0,
		dryRun: false,
	});
	const fakeHttp = (open: readonly OpenIssue[]): FakeGithub => {
		const calls: GithubCall[] = [];
		const http: Http = {
			token: "",
			requests: () => calls.length,
			allowance: () => undefined,
			raw: () => Promise.reject(new Error("no raw reads")),
			github(path, request) {
				calls.push({
					method: request?.method ?? "GET",
					path,
					body: request?.body ?? "",
				});
				if (!request) return Promise.resolve(open);
				return Promise.resolve({ number: 99 });
			},
		};
		return { http, calls };
	};

	it("opens a breach issue and closes a cleared one", async () => {
		const { http, calls } = fakeHttp([
			{ number: 41, title: "[ci-health] M2: nothing landed" },
		]);
		const done = await syncIssues(http, "o/r", breach, {
			assignee: "",
			runUrl: "",
		});
		assert.deepEqual(done, ["M1: opened #99", "M2: closed #41"]);
		const created = JSON.parse(calls[1]?.body ?? "{}");
		assert.match(
			created.title,
			/^\[ci-health\] M1: open stack #4350 is 305 layers deep/,
		);
		assert.deepEqual(created.labels, ["ci-health"]);
		assert.deepEqual(
			calls.slice(2).map((call) => `${call.method} ${call.path}`),
			["POST /repos/o/r/issues/41/comments", "PATCH /repos/o/r/issues/41"],
		);
	});

	it("updates an open breach issue in place", async () => {
		const { http, calls } = fakeHttp([
			{ number: 40, title: "[ci-health] M1: old summary" },
		]);
		const report: MergeFlowReport = breach;
		assert.deepEqual(
			await syncIssues(http, "o/r", report, { assignee: "", runUrl: "" }),
			["M1: updated #40"],
		);
		assert.equal(calls[1]?.method, "PATCH");
	});
});

describe("merge flow M5: the CI health monitor itself", () => {
	const measured = { ...recorded, windowEnd: "2026-12-26T12:00:00Z" };
	const reported = (healthReportAt: string | null) =>
		signalM5({ ...measured, healthReportAt }, thresholds);

	it("is raised only once its newest report passes the limit or is gone", () => {
		assert.equal(reported("2026-12-24T12:00:00Z").state, "clear");
		assert.equal(reported("2026-12-24T11:59:00Z").state, "breach");
		assert.equal(reported(null).state, "breach");
		assert.equal(signalM5(measured, thresholds).state, "unknown");
	});
});

describe("merge flow M6: merge groups waiting for a runner", () => {
	type Moment = Readonly<{
		at: string;
		runs: readonly Readonly<{ id: number; event: string; jobs: JsonValue[] }>[];
	}>;
	const moments: Readonly<Record<"clear" | "starved", Moment>> = JSON.parse(
		readFileSync(
			join(
				import.meta.dirname,
				"fixtures/merge-flow/2026-12-26-runner-wait.json",
			),
			"utf8",
		),
	);
	const measure = async (
		{ at, runs }: Moment,
		maxRequests = 100,
		limits = thresholds,
	) => {
		const read: string[] = [];
		const http: Http = {
			token: "",
			requests: () => read.length,
			allowance: () => undefined,
			raw: () => Promise.reject(new Error("no raw reads")),
			async github(path): Promise<JsonValue> {
				const run = runs.find(({ id }) => path.includes(`/runs/${id}/jobs?`));
				assert.ok(run, path);
				read.push(run.event);
				return { jobs: run.jobs };
			},
		};
		const listed = parseRunRecords({
			workflow_runs: runs.map(({ id, event }) => ({
				id,
				event,
				status: "in_progress",
				created_at: at,
			})),
		});
		const measured = await withHostedJobs(
			http,
			{ ...empty, windowEnd: at, runs: listed },
			limits,
			maxRequests,
		);
		return { read, result: signalM6(measured, limits) };
	};

	it("replays 2026-12-26 05:00Z: names the pull request jobs that hold the runners merge groups wait for", async () => {
		const { result } = await measure(moments.starved);
		assert.equal(result.state, "breach");
		assert.match(
			result.summary,
			/^\d+ merge-group jobs waiting over 8 min for a GitHub-hosted runner, the oldest 19 min, while pull request jobs hold 16 and merge-group jobs \d+$/u,
		);
		assert.match(
			result.evidence.join("\n"),
			/"PR impact gate" of run 51897998143/u,
		);
	});

	it("is clear 55 minutes earlier, when merge groups got runners, without reading a pull request run", async () => {
		const { read, result } = await measure(moments.clear);
		assert.equal(result.state, "clear");
		assert.deepEqual([...new Set(read)], ["merge_group"]);
	});

	it("does not call an unread merge group clear, and says when the count is partial", async () => {
		assert.equal((await measure(moments.clear, 0)).result.state, "unknown");
		assert.equal(signalM6(empty, thresholds).state, "unknown");
		const groups = moments.starved.runs.filter(
			({ event }) => event === "merge_group",
		).length;
		const { result } = await measure(moments.starved, groups + 1);
		assert.match(result.summary, /pull request jobs hold at least \d+/u);
	});
});

describe("merge flow thresholds come from CUE", () => {
	it("exports the committed thresholds", () => {
		assert.deepEqual(exportThresholds(cue), thresholds);
	});

	it("refuses thresholds the schema forbids", () => {
		const dir = mkdtempSync(join(tmpdir(), "merge-flow-"));
		try {
			const file = join(dir, "merge_flow.cue");
			writeFileSync(
				file,
				readFileSync(THRESHOLDS_CUE, "utf8").replace(
					/maxLandingGapMinutes:\s+60/,
					"maxLandingGapMinutes: 10",
				),
			);
			assert.throws(() => exportThresholds(cue, file));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("merge flow workflow", () => {
	const read = (path: string): string => readFileSync(join(root, path), "utf8");

	it("imports only node builtins, the monitor, its issue sync and the input schemas", () => {
		const imports = [
			...read("scripts/ci/merge-flow-metrics.mts").matchAll(
				/^import [^;]*? from "([^"]+)";$/gms,
			),
		].map((match) => match[1] ?? "");
		assert.ok(imports.length > 0);
		for (const specifier of imports)
			assert.match(
				specifier,
				/^(node:|#hobo\/ci-core\/stranded-sweep$|\.\/(?:ci-health|github-allowance|queue-conflicts|signal-issues)\.mts$|\.\.\/lib\/input-schemas\.mts$)/,
				specifier,
			);
	});

	it("runs after every Fabric run, on schedule and on dispatch, so a queue that builds nothing is still measured", () => {
		const workflow = read(".github/workflows/ci-health.yml");
		assert.match(
			workflow,
			/workflow_run:\n {4}workflows: \["HoBo CI Fabric"\]\n {4}types: \[completed\]/,
		);
		assert.match(
			workflow,
			/github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch' \|\|\n {6}github\.event_name == 'workflow_run'\n {4}name: Merge flow/,
		);
		assert.match(workflow, /run: node scripts\/ci\/merge-flow-metrics\.mts$/m);
		assert.match(
			workflow,
			/name: \$\{\{ inputs\.dry-run && 'merge-flow-dry-run' \|\| 'merge-flow-report' \}\}\n {10}path: merge-flow-report\.json/,
		);
	});
});

describe("merge flow M4: a queue entry without a run", () => {
	const at = (clock: string) => `2026-12-20T${clock}:00Z`;
	const queueRun = (number: number, clock: string, doneClock?: string) => ({
		event: "merge_group",
		conclusion: doneClock === undefined ? "in_progress" : "success",
		completedAt: doneClock === undefined ? undefined : at(doneClock),
		baseRefs: ["main"],
		branch: `gh-readonly-queue/main/pr-${number}-${number.toString(16).padStart(40, "0")}`,
		createdAt: at(clock),
	});
	const stalled = (now: string, landedAt = "05:57"): Recorded => ({
		...empty,
		windowStart: at("00:00"),
		windowEnd: at(now),
		landed: [
			{
				number: 5581,
				createdAt: at("03:00"),
				mergedAt: at(landedAt),
				readyAt: null,
				queuedAt: null,
			},
		],
		open: [6316, 6317, 6293].map((number) => ({
			number,
			base: "main",
			head: `b${number}`,
			draft: false,
			createdAt: at("04:00"),
		})),
		enqueues: [
			{ number: 6316, at: at("05:43") },
			{ number: 6317, at: at("05:45") },
			{ number: 6293, at: at("05:58") },
		],
		runs: [queueRun(6317, "05:51", "06:01")],
	});
	const m4 = (recorded: Recorded) =>
		evaluate(recorded, {
			thresholds,
			generatedAt: recorded.windowEnd,
			requests: 0,
			dryRun: true,
		}).signals.M4;

	it("replays 2026-12-20: #6316 queued at 05:43 gets no run while #6317 behind it runs green", () => {
		const result = m4(stalled("05:54", "05:40"));
		assert.equal(result.state, "breach");
		assert.match(result.summary, /#6316/u);
		assert.doesNotMatch(result.summary, /#6293/u);
		assert.match(
			result.evidence.join("\n"),
			/#6316 joined the merge queue at 2026-12-20T05:43:00Z and has had no merge_group run for 11 min, while #6317/u,
		);
		assert.match(result.evidence.join("\n"), /--pr=6316/u);
		assert.match(
			result.evidence.join("\n"),
			/close #6316 to take it out of the merge queue/u,
		);
	});

	it("replays 2026-12-20: #6317's group is green from 06:01 while main stays idle, and names the oldest entry", () => {
		const idle = (now: string, headDone: string) =>
			m4({
				...stalled(now),
				runs: [
					queueRun(6317, "05:51", "06:01"),
					queueRun(6316, "05:50", headDone),
				],
			});
		const result = idle("06:32", "06:01");
		assert.equal(result.state, "breach");
		assert.match(
			result.summary,
			/main idle 31 min with green queued groups behind #6316/u,
		);
		assert.match(result.evidence.join("\n"), /#6316, #6317/u);
		assert.match(result.evidence.join("\n"), /close #6316/u);
		assert.equal(idle("06:31", "06:01").state, "clear");
	});

	it("does not advise closing a head whose group is building or has only just finished", () => {
		for (const head of [
			queueRun(6316, "06:20"),
			queueRun(6316, "06:20", "06:31"),
		]) {
			const result = m4({
				...stalled("06:32"),
				runs: [queueRun(6317, "05:51", "06:01"), head],
			});
			assert.equal(result.state, "breach");
			assert.match(result.evidence.join("\n"), /leave it queued/u);
			assert.doesNotMatch(result.evidence.join("\n"), /close #/u);
		}
	});

	it("does not call an idle main a stall when no queued group is green", () => {
		assert.equal(
			m4({
				...stalled("06:40"),
				runs: [
					{ ...queueRun(6317, "05:51", "06:01"), conclusion: "failure" },
					queueRun(6316, "06:00"),
				],
			}).state,
			"clear",
		);
	});

	it("counts every entry the queue built past", () => {
		assert.match(
			m4({
				...stalled("06:00"),
				enqueues: [
					{ number: 6316, at: at("05:43") },
					{ number: 6293, at: at("05:44") },
					{ number: 6317, at: at("05:45") },
				],
			}).summary,
			/^2 merge-queue entries without a merge_group run for over 10 min: #6316, #6293$/u,
		);
	});

	it("waits the threshold before calling an entry stalled", () => {
		assert.equal(m4(stalled("05:53", "05:40")).state, "clear");
	});

	it("does not call a slot wait a stall: the head has a run and nothing queued after the entry has one", () => {
		assert.equal(
			m4({ ...stalled("06:30", "06:20"), runs: [queueRun(6316, "05:50")] })
				.state,
			"clear",
		);
	});

	it("replays 05:58Z to 07:12Z on 2026-12-20: #6293 heads the queue with no run and nothing behind it runs", () => {
		const headless = (now: string): Recorded => ({
			...stalled(now, "05:57"),
			open: [6293, 6322].map((number) => ({
				number,
				base: "main",
				head: `b${number}`,
				draft: false,
				createdAt: at("04:00"),
			})),
			enqueues: [
				{ number: 6293, at: at("05:58") },
				{ number: 6322, at: at("06:05") },
			],
			runs: [],
		});
		const result = m4(headless("06:09"));
		assert.equal(result.state, "breach");
		assert.match(result.summary, /#6293/u);
		assert.doesNotMatch(result.summary, /#6322/u);
		assert.match(
			result.evidence.join("\n"),
			/#6293 joined the merge queue at 2026-12-20T05:58:00Z and has had no merge_group run for 11 min, while it has headed the queue since 2026-12-20T05:58:00Z and the queue builds nothing past it; close #6293/u,
		);
		assert.equal(m4(headless("06:08")).state, "clear");
		const behindAnother = (now: string) =>
			m4({
				...headless(now),
				enqueues: [
					{ number: 6289, at: at("05:40") },
					...headless(now).enqueues,
				],
				removals: [
					{ number: 6289, at: at("06:09"), byBot: true, mergedAt: at("06:09") },
				],
			}).state;
		assert.equal(behindAnother("06:19"), "clear");
		assert.equal(behindAnother("06:20"), "breach");
	});

	it("clears once the entry runs or leaves the queue", () => {
		assert.equal(
			m4({
				...stalled("06:30", "06:20"),
				runs: [queueRun(6317, "05:51"), queueRun(6316, "06:10")],
			}).state,
			"clear",
		);
		assert.equal(
			m4({
				...stalled("06:30", "06:20"),
				removals: [
					{ number: 6316, at: at("06:27"), byBot: false, mergedAt: null },
				],
			}).state,
			"clear",
		);
	});

	const MINUTE = 60_000;
	const origin = Date.parse(at("04:00"));
	const entries = fc.uniqueArray(
		fc.record({
			number: fc.integer({ min: 1000, max: 9999 }),
			addedMinute: fc.integer({ min: 0, max: 120 }),
			runAfter: fc.option(fc.integer({ min: 0, max: 60 }), { nil: undefined }),
			greenAfter: fc.option(fc.integer({ min: 1, max: 30 }), {
				nil: undefined,
			}),
			completionRecorded: fc.boolean(),
			removedAfter: fc.option(fc.integer({ min: 1, max: 60 }), {
				nil: undefined,
			}),
		}),
		{ minLength: 1, maxLength: 8, selector: (entry) => entry.number },
	);
	type Generated = Readonly<{
		number: number;
		addedMinute: number;
		runAfter: number | undefined;
		greenAfter: number | undefined;
		completionRecorded: boolean;
		removedAfter: number | undefined;
	}>;
	const iso = (minute: number) =>
		new Date(origin + minute * MINUTE).toISOString();
	const greenMinute = (entry: Generated) =>
		entry.runAfter === undefined || entry.greenAfter === undefined
			? undefined
			: entry.addedMinute + entry.runAfter + entry.greenAfter;
	const world = (
		all: readonly Generated[],
		nowMinute: number,
		landings: readonly number[] = [],
	): Recorded => ({
		...empty,
		windowStart: iso(-1000),
		windowEnd: iso(nowMinute),
		landed: landings
			.filter((minute) => minute <= nowMinute)
			.map((minute, index) => ({
				number: index + 1,
				createdAt: iso(-1000),
				mergedAt: iso(minute),
				readyAt: null,
				queuedAt: null,
			})),
		open: all.map((entry) => ({
			number: entry.number,
			base: "main",
			head: `b${entry.number}`,
			draft: false,
			createdAt: iso(-30),
		})),
		enqueues: all.map((entry) => ({
			number: entry.number,
			at: iso(entry.addedMinute),
		})),
		removals: all.flatMap((entry) =>
			entry.removedAfter !== undefined &&
			entry.addedMinute + entry.removedAfter <= nowMinute
				? [
						{
							number: entry.number,
							at: iso(entry.addedMinute + entry.removedAfter),
							byBot: true,
							mergedAt: null,
						},
					]
				: [],
		),
		runs: all.flatMap((entry) => {
			if (
				entry.runAfter === undefined ||
				entry.addedMinute + entry.runAfter > nowMinute
			)
				return [];
			const done = greenMinute(entry);
			const green = done !== undefined && done <= nowMinute;
			return [
				{
					...queueRun(entry.number, "00:00"),
					createdAt: iso(entry.addedMinute + entry.runAfter),
					conclusion: green ? "success" : "in_progress",
					completedAt:
						green && entry.completionRecorded ? iso(done) : undefined,
				},
			];
		}),
	});
	const landings = fc.array(fc.integer({ min: -200, max: 240 }), {
		maxLength: 3,
	});

	it("calls the queue stalled exactly when one green group stayed queued for longer than the limit and nothing landed", () => {
		fc.assert(
			fc.property(
				entries,
				landings,
				fc.integer({ min: 0, max: 240 }),
				(all, landed, nowMinute) => {
					const first = nowMinute - thresholds.maxQueueStallMinutes - 1;
					const interval = Array.from(
						{ length: nowMinute - first + 1 },
						(_, offset) => first + offset,
					);
					const greenAndQueued = (entry: Generated, minute: number) => {
						const green = greenMinute(entry);
						return (
							entry.completionRecorded &&
							green !== undefined &&
							green <= minute &&
							(entry.removedAfter === undefined ||
								minute < entry.addedMinute + entry.removedAfter)
						);
					};
					const expected =
						all.some((entry) =>
							interval.every((minute) => greenAndQueued(entry, minute)),
						) && interval.slice(1).every((minute) => !landed.includes(minute));
					assert.equal(
						queueStall(world(all, nowMinute, landed), thresholds) !== null,
						expected,
					);
				},
			),
			{ numRuns: 1000 },
		);
	});

	it("gives the same M4 result however long main was quiet before the first enqueue", () => {
		fc.assert(
			fc.property(
				entries,
				fc.integer({ min: 0, max: 240 }),
				fc.integer({ min: 0, max: 600 }),
				(all, nowMinute, quiet) => {
					const firstEnqueue = Math.min(
						...all.map((entry) => entry.addedMinute),
					);
					assert.deepEqual(
						m4(world(all, nowMinute, [firstEnqueue - quiet])),
						m4(world(all, nowMinute, [firstEnqueue])),
					);
				},
			),
			{ numRuns: 500 },
		);
	});

	it("reports every stalled entry within the threshold once it has headed the queue that long or a later entry has run, and never one that ran or left", () => {
		fc.assert(
			fc.property(
				entries,
				fc.integer({ min: 0, max: 240 }),
				(all, nowMinute) => {
					const recorded = world(all, nowMinute);
					const reported = new Set(
						runlessEntries(recorded, thresholds).map((entry) => entry.number),
					);
					const ran = (entry: Generated) =>
						entry.runAfter !== undefined &&
						entry.addedMinute + entry.runAfter <= nowMinute;
					const left = (entry: Generated) =>
						entry.removedAfter !== undefined &&
						entry.addedMinute + entry.removedAfter <= nowMinute;
					for (const entry of all) {
						if (ran(entry) || left(entry) || entry.addedMinute > nowMinute)
							assert.ok(
								!reported.has(entry.number),
								`reported #${entry.number}`,
							);
						const overtaken = all.some(
							(other) =>
								other.number !== entry.number &&
								other.addedMinute > entry.addedMinute &&
								ran(other),
						);
						const queuedNow = all.filter(
							(other) => other.addedMinute <= nowMinute && !left(other),
						);
						const heads =
							queuedNow.length > 0 &&
							queuedNow.every(
								(other) => other.addedMinute >= entry.addedMinute,
							) &&
							queuedNow.filter(
								(other) => other.addedMinute === entry.addedMinute,
							).length === 1;
						const headFor =
							nowMinute -
							Math.max(
								entry.addedMinute,
								...all
									.filter(
										(other) =>
											other.addedMinute <= entry.addedMinute &&
											other.number !== entry.number &&
											left(other),
									)
									.map(
										(other) => other.addedMinute + (other.removedAfter ?? 0),
									),
							);
						const stuckAtHead =
							heads && headFor > thresholds.maxRunlessEntryMinutes;
						if (!overtaken && !stuckAtHead)
							assert.ok(
								!reported.has(entry.number) || !heads,
								`too early #${entry.number}`,
							);
						if (
							!ran(entry) &&
							!left(entry) &&
							(overtaken || stuckAtHead) &&
							nowMinute - entry.addedMinute > thresholds.maxRunlessEntryMinutes
						)
							assert.ok(reported.has(entry.number), `missed #${entry.number}`);
					}
				},
			),
			{ numRuns: 500 },
		);
	});
});
