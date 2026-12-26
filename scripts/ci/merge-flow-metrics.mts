#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { GithubThrottled } from "#hobo/ci-core/stranded-sweep";
import {
	checkInputText,
	inputOrDefault,
	readEnvironment,
} from "../lib/input-schemas.mts";
import {
	asList,
	asNumber,
	asObject,
	asText,
	createHttp,
	githubApiAccess,
	givingWay,
	ARTIFACT_NAME as HEALTH_ARTIFACT_NAME,
	type Http,
	type JsonValue,
	logAllowance,
	parseJson,
} from "./ci-health.mts";
import { READERS } from "./github-allowance.mts";
import {
	type ConflictingFiles,
	commentOnConflict,
	conflictAdvice,
	conflictPartner,
	type EntryMerge,
	fileList,
	gitConflicts,
	MAX_MERGES_WITH_ENTRIES_AHEAD,
	type QueuedBranch,
	readEntryMerges,
} from "./queue-conflicts.mts";
import { type IssueOptions, syncSignalIssues } from "./signal-issues.mts";

export const MERGE_FLOW_SIGNALS = ["M1", "M2", "M3", "M4", "M5", "M6"] as const;
export type MergeFlowSignal = (typeof MERGE_FLOW_SIGNALS)[number];

export const MERGE_FLOW_SIGNAL_NAMES = {
	M1: "stack not draining",
	M2: "landing stalled",
	M3: "queue dwell",
	M4: "merge queue stuck",
	M5: "CI health monitor stopped",
	M6: "merge groups waiting for a runner",
} as const satisfies Readonly<Record<MergeFlowSignal, string>>;

export const ARTIFACT_NAME = "merge-flow-report";
export const REPORT_FILE = "merge-flow-report.json";
export const THRESHOLDS_CUE = join(
	import.meta.dirname,
	"data-models",
	"merge_flow.cue",
);
export const MAIN_BRANCH = "main";
export const MERGED_REMOVAL_TOLERANCE_MS = 120_000;

const PAGE_SIZE = 100;
export const MAX_REQUESTS = READERS["merge-flow"].requestsPerRun;
const RESERVED_FOR_ISSUES = 20;
const RESERVED_FOR_JOBS = 30;
const MAX_READS =
	MAX_REQUESTS - RESERVED_FOR_ISSUES - MAX_MERGES_WITH_ENTRIES_AHEAD;
const MAX_EVENT_PAGES = 80;
const MAX_RUN_PAGES_PER_SLICE = 10;
const EVENT_READ_CONCURRENCY = 4;
const HOUR_MS = 3_600_000;
const RUN_SLICE_MS = HOUR_MS / 2;
const MINUTE_MS = 60_000;

export type Thresholds = Readonly<{
	windowHours: number;
	minIntervalMinutes: number;
	slowGapMinutes: number;
	maxLandingGapMinutes: number;
	maxStackLayers: number;
	maxStackAgeHours: number;
	maxQueueDwellP90Minutes: number;
	maxRunlessEntryMinutes: number;
	maxQueueStallMinutes: number;
	maxHealthReportAgeHours: number;
	maxRunnerWaitMinutes: number;
}>;

export type LandedPull = Readonly<{
	number: number;
	createdAt: string;
	mergedAt: string;
	readyAt: string | null;
	queuedAt: string | null;
}>;

export type OpenPull = Readonly<{
	number: number;
	base: string;
	head: string;
	draft: boolean;
	createdAt: string;
	landableSince?: string;
}>;

export type QueueRemoval = Readonly<{
	number: number;
	at: string;
	byBot: boolean;
	mergedAt: string | null;
}>;

export type PullEvent = Readonly<{
	number: number;
	at: string;
}>;

export type RunRecord = Readonly<{
	event: string;
	conclusion: string;
	baseRefs: readonly string[];
	branch: string;
	createdAt: string;
	completedAt?: string | undefined;
	activeId?: number | undefined;
}>;

export type HostedJob = Readonly<{
	event: string;
	run: number;
	name: string;
	createdAt: string;
	started: boolean;
}>;

export type HostedJobs = Readonly<{
	jobs: readonly HostedJob[];
	unreadMergeGroups: number;
	unreadPullRequests: number;
}>;

export type Recorded = Readonly<{
	repository: string;
	windowStart: string;
	windowEnd: string;
	landed: readonly LandedPull[];
	open: readonly OpenPull[];
	removals: readonly QueueRemoval[];
	enqueues: readonly PullEvent[];
	runs: readonly RunRecord[];
	entryMerges?: readonly EntryMerge[];
	healthReportAt?: string | null;
	hostedJobs?: HostedJobs;
	truncated: boolean;
}>;

export type Distribution = Readonly<{
	count: number;
	medianMinutes: number | null;
	p90Minutes: number | null;
}>;

export type Stack = Readonly<{
	bottom: number;
	layers: number;
	pulls: number;
	oldestLayer: number;
	oldestLayerAgeHours: number;
}>;

export type RemovalReason = "merged" | "folded" | "evicted" | "dequeued";
export type RemovalCounts = Record<RemovalReason, number>;
export type EventCounts = Record<string, number>;
export type LandingTimes = Pick<LandedPull, "readyAt" | "queuedAt">;
export type MergedPull = Omit<LandedPull, "readyAt" | "queuedAt">;

export type RunlessEntry = Readonly<{
	number: number;
	queuedAt: string;
	waitedMinutes: number;
	headSince: string;
	overtakenBy: number | null;
}>;

export type QueueStall = Readonly<{
	idleMinutes: number;
	since: string;
	green: readonly number[];
	head: number;
	headQueuedAt: string;
	headStuck: boolean;
}>;

export type MergeFlowMetrics = Readonly<{
	landedPerDay: number;
	landings: number;
	gaps: Distribution &
		Readonly<{
			slowCount: number;
			slowTotalMinutes: number;
			currentMinutes: number;
		}>;
	leadTime: Distribution;
	queueTime: Distribution;
	removals: Readonly<RemovalCounts>;
	runlessEntries: readonly RunlessEntry[];
	queueStall: QueueStall | null;
	entryMerges: readonly EntryMerge[];
	waitingOnMain: readonly number[];
	stacks: Readonly<{
		count: number;
		deepest: Stack | null;
		oldest: Stack | null;
	}>;
	ci: Readonly<{
		runs: number;
		stackLayerRuns: number;
		mergeGroupRunWall: Distribution;
		cancelledByEvent: Readonly<EventCounts>;
		skippedByEvent: Readonly<EventCounts>;
	}>;
	queueDwell: Readonly<{
		waitBeforeRun: Distribution;
		mergeGroupCi: Distribution;
		afterCiBeforeMerge: Distribution;
	}>;
}>;

export type SignalState = "breach" | "clear" | "unknown";

export type SignalResult = Readonly<{
	state: SignalState;
	summary: string;
	evidence: readonly string[];
}>;

export type MergeFlowReport = Readonly<{
	v: 1;
	repository: string;
	windowStart: string;
	windowEnd: string;
	generatedAt: string;
	dryRun: boolean;
	outcome: "breach" | "clear" | "failed";
	failure?: string;
	truncated: boolean;
	requests: number;
	thresholds: Thresholds;
	metrics?: MergeFlowMetrics;
	signals: Readonly<Record<MergeFlowSignal, SignalResult>>;
}>;

function ms(iso: string): number {
	return Date.parse(iso);
}

function minutesBetween(from: string, to: string): number {
	return (ms(to) - ms(from)) / MINUTE_MS;
}

function round(value: number): number {
	return Math.round(value * 10) / 10;
}

function plural(count: number, word: string): string {
	if (count === 1) return `1 ${word}`;
	return `${count} ${/[^aeiou]y$/u.test(word) ? `${word.slice(0, -1)}ies` : `${word}s`}`;
}

export function percentile(
	sorted: readonly number[],
	fraction: number,
): number | null {
	if (sorted.length === 0) return null;
	const rank = Math.max(1, Math.ceil(fraction * sorted.length));
	return round(sorted[rank - 1] ?? 0);
}

export function distribution(minutes: readonly number[]): Distribution {
	const sorted = [...minutes].sort((left, right) => left - right);
	return {
		count: sorted.length,
		medianMinutes: percentile(sorted, 0.5),
		p90Minutes: percentile(sorted, 0.9),
	};
}

export function removalReason(
	removal: QueueRemoval,
	landedOnMain: ReadonlySet<number>,
): RemovalReason {
	if (
		removal.mergedAt !== null &&
		Math.abs(ms(removal.mergedAt) - ms(removal.at)) <=
			MERGED_REMOVAL_TOLERANCE_MS
	)
		return landedOnMain.has(removal.number) ? "merged" : "folded";
	return removal.byBot ? "evicted" : "dequeued";
}

export function buildStacks(
	open: readonly OpenPull[],
	nowIso: string,
): Stack[] {
	const pullsByHead = new Map<string, OpenPull[]>();
	for (const pull of open) {
		const sharing = pullsByHead.get(pull.head) ?? [];
		if (!sharing.some((other) => other.number === pull.number))
			pullsByHead.set(pull.head, [...sharing, pull]);
	}
	const unambiguousParent = (base: string): OpenPull | undefined => {
		const candidates = pullsByHead.get(base);
		return candidates?.length === 1 ? candidates[0] : undefined;
	};
	const children = new Map<number, OpenPull[]>();
	const bottoms: OpenPull[] = [];
	for (const pull of open) {
		const parent =
			pull.base === MAIN_BRANCH ? undefined : unambiguousParent(pull.base);
		if (parent === undefined || parent.number === pull.number) {
			bottoms.push(pull);
			continue;
		}
		children.set(parent.number, [...(children.get(parent.number) ?? []), pull]);
	}
	const nowMs = ms(nowIso);
	return bottoms.map((bottom) => {
		let layers = 0;
		const members: OpenPull[] = [];
		const seen = new Set<number>();
		let level: OpenPull[] = [bottom];
		while (level.length > 0) {
			layers += 1;
			const next: OpenPull[] = [];
			for (const pull of level) {
				if (seen.has(pull.number)) continue;
				seen.add(pull.number);
				members.push(pull);
				next.push(...(children.get(pull.number) ?? []));
			}
			level = next.filter((pull) => !seen.has(pull.number));
		}
		const ready = members.filter((pull) => !pull.draft);
		const oldest = [...(ready.length > 0 ? ready : members)].sort(
			(left, right) => ms(left.createdAt) - ms(right.createdAt),
		)[0];
		return {
			bottom: bottom.number,
			layers,
			pulls: members.length,
			oldestLayer: oldest?.number ?? bottom.number,
			oldestLayerAgeHours: round(
				(nowMs - ms(oldest?.createdAt ?? nowIso)) / HOUR_MS,
			),
		};
	});
}

function countBy(runs: readonly RunRecord[], conclusion: string) {
	const counts = new Map<string, number>();
	for (const run of runs)
		if (run.conclusion === conclusion)
			counts.set(run.event, (counts.get(run.event) ?? 0) + 1);
	return Object.fromEntries(counts);
}

export function queuedPull(branch: string): number | undefined {
	const match =
		/^gh-readonly-queue\/[^/]+(?:\/[^/]+)*\/pr-(\d+)-[0-9a-f]+$/u.exec(branch);
	return match?.[1] ? Number(match[1]) : undefined;
}

export function queuedEntries(recorded: Recorded): Map<number, string> {
	const open = new Set(recorded.open.map((pull) => pull.number));
	const latest = (times: readonly string[]) =>
		times.reduce<string | undefined>(
			(last, at) => (last === undefined || ms(at) > ms(last) ? at : last),
			undefined,
		);
	const queued = new Map<number, string>();
	for (const number of new Set(recorded.enqueues.map((add) => add.number))) {
		const added = latest(
			recorded.enqueues
				.filter((add) => add.number === number)
				.map((add) => add.at),
		);
		const removed = latest(
			recorded.removals
				.filter((removal) => removal.number === number)
				.map((removal) => removal.at),
		);
		if (
			added !== undefined &&
			open.has(number) &&
			(removed === undefined || ms(removed) < ms(added))
		)
			queued.set(number, added);
	}
	return queued;
}

function later(left: string, right: string): string {
	return ms(right) > ms(left) ? right : left;
}

function queueRunsSince(
	recorded: Recorded,
	number: number,
	since: string,
): RunRecord[] {
	return recorded.runs.filter(
		(run) =>
			run.event === "merge_group" &&
			queuedPull(run.branch) === number &&
			ms(run.createdAt) >= ms(since),
	);
}

function headSince(
	recorded: Recorded,
	number: number,
	queuedAt: string,
): string {
	return recorded.removals
		.filter(
			(removal) =>
				removal.number !== number &&
				ms(removal.at) > ms(queuedAt) &&
				ms(removal.at) <= ms(recorded.windowEnd) &&
				!recorded.enqueues.some(
					(add) =>
						add.number === removal.number &&
						ms(add.at) > ms(queuedAt) &&
						ms(add.at) <= ms(removal.at),
				),
		)
		.map((removal) => removal.at)
		.reduce(later, queuedAt);
}

export function queueDwellParts(
	recorded: Recorded,
	pull: LandedPull,
): Readonly<{ wait: number; ci: number; after: number }> | undefined {
	if (pull.queuedAt === null) return undefined;
	const successful = queueRunsSince(recorded, pull.number, pull.queuedAt)
		.filter(
			(run) =>
				run.conclusion === "success" &&
				run.completedAt !== undefined &&
				ms(run.completedAt) <= ms(pull.mergedAt),
		)
		.sort((left, right) => ms(left.createdAt) - ms(right.createdAt));
	const first = successful[0];
	const last = successful.at(-1);
	if (first === undefined || last?.completedAt === undefined) return undefined;
	return {
		wait: minutesBetween(pull.queuedAt, first.createdAt),
		ci: minutesBetween(first.createdAt, last.completedAt),
		after: minutesBetween(last.completedAt, pull.mergedAt),
	};
}

function greenSince(
	recorded: Recorded,
	number: number,
	queuedAt: string,
): string | undefined {
	return queueRunsSince(recorded, number, queuedAt)
		.flatMap((run) =>
			run.conclusion === "success" &&
			run.completedAt !== undefined &&
			ms(run.completedAt) <= ms(recorded.windowEnd)
				? [run.completedAt]
				: [],
		)
		.sort((left, right) => ms(left) - ms(right))[0];
}

export function runlessEntries(
	recorded: Recorded,
	thresholds: Thresholds,
): RunlessEntry[] {
	const queued = queuedEntries(recorded);
	const ranSince = (number: number, since: string) =>
		queueRunsSince(recorded, number, since).length > 0;
	const built = recorded.enqueues.filter((add) => ranSince(add.number, add.at));
	const head = [...queued].sort(
		([, left], [, right]) => ms(left) - ms(right),
	)[0]?.[0];
	return [...queued]
		.flatMap(([number, queuedAt]) => {
			const waited = minutesBetween(queuedAt, recorded.windowEnd);
			if (
				ranSince(number, queuedAt) ||
				waited <= thresholds.maxRunlessEntryMinutes
			)
				return [];
			const overtaker = built
				.filter((add) => add.number !== number && ms(add.at) > ms(queuedAt))
				.sort((left, right) => ms(left.at) - ms(right.at))[0];
			const heads = headSince(recorded, number, queuedAt);
			return overtaker ||
				(number === head &&
					minutesBetween(heads, recorded.windowEnd) >
						thresholds.maxRunlessEntryMinutes)
				? [
						{
							number,
							queuedAt,
							waitedMinutes: round(waited),
							headSince: heads,
							overtakenBy: overtaker?.number ?? null,
						},
					]
				: [];
		})
		.sort((left, right) => ms(left.queuedAt) - ms(right.queuedAt));
}

export function queueStall(
	recorded: Recorded,
	thresholds: Thresholds,
): QueueStall | null {
	const queued = [...queuedEntries(recorded)].sort(
		(left, right) => ms(left[1]) - ms(right[1]),
	);
	const green = queued.flatMap(([number, queuedAt]) => {
		const at = greenSince(recorded, number, queuedAt);
		return at === undefined ? [] : [{ number, at }];
	});
	const head = queued[0];
	const firstGreen = [...green].sort(
		(left, right) => ms(left.at) - ms(right.at),
	)[0];
	if (head === undefined || firstGreen === undefined) return null;
	const since = recorded.landed
		.map((pull) => pull.mergedAt)
		.filter((at) => ms(at) <= ms(recorded.windowEnd))
		.reduce(later, firstGreen.at);
	const overLimit = (at: string) =>
		minutesBetween(at, recorded.windowEnd) > thresholds.maxQueueStallMinutes;
	if (!overLimit(since)) return null;
	const headRun = queueRunsSince(recorded, head[0], head[1]).sort(
		(left, right) => ms(right.createdAt) - ms(left.createdAt),
	)[0];
	return {
		idleMinutes: round(minutesBetween(since, recorded.windowEnd)),
		since,
		green: green.map((entry) => entry.number),
		head: head[0],
		headQueuedAt: head[1],
		headStuck:
			headRun === undefined ||
			(headRun.completedAt !== undefined && overLimit(headRun.completedAt)),
	};
}

export function computeMetrics(
	recorded: Recorded,
	thresholds: Thresholds,
): MergeFlowMetrics {
	const landed = [...recorded.landed]
		.filter(
			(pull) =>
				ms(pull.mergedAt) >= ms(recorded.windowStart) &&
				ms(pull.mergedAt) <= ms(recorded.windowEnd),
		)
		.sort((left, right) => ms(left.mergedAt) - ms(right.mergedAt));
	const gapMinutes: number[] = [];
	for (let index = 1; index < landed.length; index++) {
		const previous = landed[index - 1];
		const current = landed[index];
		if (previous && current)
			gapMinutes.push(minutesBetween(previous.mergedAt, current.mergedAt));
	}
	const last = landed.at(-1);
	const currentMinutes = minutesBetween(
		last?.mergedAt ?? recorded.windowStart,
		recorded.windowEnd,
	);
	const allGaps = [...gapMinutes, currentMinutes];
	const slow = allGaps.filter((gap) => gap > thresholds.slowGapMinutes);
	const windowDays =
		(ms(recorded.windowEnd) - ms(recorded.windowStart)) / (24 * HOUR_MS);
	const landedOnMain = new Set(landed.map((pull) => pull.number));
	const removals = {
		merged: 0,
		folded: 0,
		evicted: 0,
		dequeued: 0,
	} satisfies RemovalCounts;
	for (const removal of recorded.removals)
		if (
			ms(removal.at) >= ms(recorded.windowStart) &&
			ms(removal.at) <= ms(recorded.windowEnd)
		)
			removals[removalReason(removal, landedOnMain)] += 1;
	const stacks = buildStacks(recorded.open, recorded.windowEnd);
	const deepest =
		[...stacks].sort(
			(left, right) => right.layers - left.layers || right.pulls - left.pulls,
		)[0] ?? null;
	const oldest =
		[...stacks]
			.filter((stack) => stack.layers >= 2)
			.sort(
				(left, right) => right.oldestLayerAgeHours - left.oldestLayerAgeHours,
			)[0] ?? null;
	return {
		landings: landed.length,
		landedPerDay: windowDays > 0 ? round(landed.length / windowDays) : 0,
		gaps: {
			...distribution(allGaps),
			slowCount: slow.length,
			slowTotalMinutes: round(slow.reduce((sum, gap) => sum + gap, 0)),
			currentMinutes: round(currentMinutes),
		},
		leadTime: distribution(
			landed.map((pull) =>
				minutesBetween(pull.readyAt ?? pull.createdAt, pull.mergedAt),
			),
		),
		queueTime: distribution(
			landed.flatMap((pull) =>
				pull.queuedAt ? [minutesBetween(pull.queuedAt, pull.mergedAt)] : [],
			),
		),
		removals,
		runlessEntries: runlessEntries(recorded, thresholds),
		queueStall: queueStall(recorded, thresholds),
		entryMerges: recorded.entryMerges ?? [],
		waitingOnMain: recorded.open
			.filter(
				(pull) =>
					pull.base === MAIN_BRANCH &&
					!pull.draft &&
					minutesBetween(
						pull.landableSince ?? pull.createdAt,
						recorded.windowEnd,
					) > thresholds.maxLandingGapMinutes,
			)
			.map((pull) => pull.number)
			.sort((left, right) => left - right),
		stacks: { count: stacks.length, deepest, oldest },
		ci: {
			runs: recorded.runs.length,
			stackLayerRuns: recorded.runs.filter((run) =>
				run.baseRefs.some((base) => base !== MAIN_BRANCH),
			).length,
			mergeGroupRunWall: distribution(
				recorded.runs.flatMap((run) =>
					run.event === "merge_group" &&
					run.conclusion === "success" &&
					run.completedAt !== undefined &&
					ms(run.createdAt) >= ms(recorded.windowStart) &&
					ms(run.completedAt) <= ms(recorded.windowEnd)
						? [minutesBetween(run.createdAt, run.completedAt)]
						: [],
				),
			),
			cancelledByEvent: countBy(recorded.runs, "cancelled"),
			skippedByEvent: countBy(recorded.runs, "skipped"),
		},
		queueDwell: (() => {
			const parts = landed.flatMap((pull) => {
				const breakdown = queueDwellParts(recorded, pull);
				return breakdown ? [breakdown] : [];
			});
			return {
				waitBeforeRun: distribution(parts.map((part) => part.wait)),
				mergeGroupCi: distribution(parts.map((part) => part.ci)),
				afterCiBeforeMerge: distribution(parts.map((part) => part.after)),
			};
		})(),
	};
}

function stackLine(label: string, stack: Stack): string {
	return `${label}: #${stack.bottom} at the bottom, ${plural(stack.layers, "layer")} (${plural(stack.pulls, "open PR")}), oldest layer #${stack.oldestLayer} open ${stack.oldestLayerAgeHours} h`;
}

export function signalM1(
	metrics: MergeFlowMetrics,
	thresholds: Thresholds,
): SignalResult {
	const { deepest, oldest } = metrics.stacks;
	const tooDeep =
		deepest !== null && deepest.layers > thresholds.maxStackLayers;
	const tooOld =
		oldest !== null && oldest.oldestLayerAgeHours > thresholds.maxStackAgeHours;
	const evidence = [
		...(deepest ? [stackLine("deepest stack", deepest)] : []),
		...(oldest && oldest.bottom !== deepest?.bottom
			? [stackLine("oldest stack", oldest)]
			: []),
	];
	if (!tooDeep && !tooOld)
		return {
			state: "clear",
			summary: deepest
				? `deepest open stack ${plural(deepest.layers, "layer")}`
				: "no open stacks",
			evidence,
		};
	const reasons = [
		...(tooDeep && deepest
			? [
					`open stack #${deepest.bottom} is ${deepest.layers} layers deep (limit ${thresholds.maxStackLayers})`,
				]
			: []),
		...(tooOld && oldest
			? [
					`stack #${oldest.bottom} has a layer open ${oldest.oldestLayerAgeHours} h (limit ${thresholds.maxStackAgeHours} h)`,
				]
			: []),
	];
	return { state: "breach", summary: reasons.join("; "), evidence };
}

export function signalM2(
	metrics: MergeFlowMetrics,
	thresholds: Thresholds,
): SignalResult {
	const gap = metrics.gaps.currentMinutes;
	const waiting = metrics.waitingOnMain;
	const evidence = [
		`${plural(metrics.landings, "landing")} in the window, ${metrics.landedPerDay} per day`,
		`${plural(metrics.gaps.slowCount, "gap")} over ${thresholds.slowGapMinutes} min, ${metrics.gaps.slowTotalMinutes} min in all`,
		...(waiting.length > 0
			? [
					`ready PRs targeting main: ${waiting
						.slice(0, 20)
						.map((number) => `#${number}`)
						.join(", ")}${waiting.length > 20 ? ", …" : ""}`,
				]
			: []),
	];
	if (gap > thresholds.maxLandingGapMinutes && waiting.length > 0)
		return {
			state: "breach",
			summary: `nothing landed on main for ${Math.round(gap)} min while ${plural(waiting.length, "ready PR")} target it`,
			evidence,
		};
	return {
		state: "clear",
		summary: `last landing ${Math.round(gap)} min ago`,
		evidence,
	};
}

export function signalM3(
	metrics: MergeFlowMetrics,
	thresholds: Thresholds,
): SignalResult {
	const { queueTime, queueDwell, ci, removals } = metrics;
	const evidence = [
		`queue time median ${queueTime.medianMinutes ?? "n/a"} min, p90 ${queueTime.p90Minutes ?? "n/a"} min over ${plural(queueTime.count, "landing")}`,
		`where queue time goes (matched landings): wait before first merge_group run p90 ${minutes(queueDwell.waitBeforeRun.p90Minutes)}, merge_group CI p90 ${minutes(queueDwell.mergeGroupCi.p90Minutes)}, after green before merged p90 ${minutes(queueDwell.afterCiBeforeMerge.p90Minutes)}`,
		`merge_group workflow wall p90 ${minutes(ci.mergeGroupRunWall.p90Minutes)} over ${plural(ci.mergeGroupRunWall.count, "successful run")} in the window`,
		`left the queue: ${removals.merged} landed on main, ${removals.folded} merged into a stack branch, ${removals.evicted} evicted by the queue, ${removals.dequeued} removed by a person`,
	];
	if (queueTime.p90Minutes === null)
		return {
			state: "unknown",
			summary: "no queued landing in the window",
			evidence,
		};
	if (queueTime.p90Minutes > thresholds.maxQueueDwellP90Minutes)
		return {
			state: "breach",
			summary: `merge queue p90 ${queueTime.p90Minutes} min (limit ${thresholds.maxQueueDwellP90Minutes} min)`,
			evidence,
		};
	return {
		state: "clear",
		summary: `merge queue p90 ${queueTime.p90Minutes} min`,
		evidence,
	};
}

export function stuckEntries(
	recorded: Recorded,
	thresholds: Thresholds,
): Map<number, string> {
	const stall = queueStall(recorded, thresholds);
	return new Map([
		...runlessEntries(recorded, thresholds).map(
			({ number, queuedAt }) => [number, queuedAt] as const,
		),
		...(stall?.headStuck ? [[stall.head, stall.headQueuedAt] as const] : []),
	]);
}

function builtAhead(
	recorded: Recorded,
	stuck: ReadonlyMap<number, string>,
	queuedAt: string,
): QueuedBranch[] {
	return [...queuedEntries(recorded)]
		.filter(
			([number, at]) =>
				!stuck.has(number) &&
				ms(at) < ms(queuedAt) &&
				queueRunsSince(recorded, number, at).length > 0,
		)
		.sort(([, left], [, right]) => ms(left) - ms(right))
		.flatMap(([number]) => {
			const branch = recorded.open.find((pull) => pull.number === number)?.head;
			return branch === undefined ? [] : [{ number, branch }];
		});
}

function stuckAdvice(number: number, merges: readonly EntryMerge[]): string {
	const merge = merges.find((entry) => entry.number === number);
	if (merge?.state === "conflicts")
		return `it conflicts with ${conflictPartner(merge.ahead)} in ${fileList(merge.files)}, so ${conflictAdvice(number, merge.ahead)}`;
	const requeue = `close #${number} to take it out of the merge queue (turning auto-merge off leaves it queued), then reopen it and queue it again with \`pnpm run stack:land -- --apply --pr=${number}\``;
	return merge?.state === "unread"
		? `${requeue} (whether it conflicts could not be read: ${merge.reason})`
		: requeue;
}

export function signalM4(
	metrics: MergeFlowMetrics,
	thresholds: Thresholds,
): SignalResult {
	const {
		runlessEntries: entries,
		queueStall: stall,
		entryMerges: merges,
	} = metrics;
	const conflictLabel = (number: number) => {
		const merge = merges.find((entry) => entry.number === number);
		if (merge?.state !== "conflicts") return "";
		return ` (conflicts with ${merge.ahead === null ? "main" : `#${merge.ahead}`})`;
	};
	const evidence = entries.map(
		(entry) =>
			`#${entry.number} joined the merge queue at ${entry.queuedAt} and has had no merge_group run for ${entry.waitedMinutes} min, while ${entry.overtakenBy === null ? `it has headed the queue since ${entry.headSince} and the queue builds nothing past it` : `#${entry.overtakenBy}, queued after it, has one`}; ${stuckAdvice(entry.number, merges)}`,
	);
	if (stall)
		evidence.push(
			`nothing landed on main in the ${stall.idleMinutes} min since ${stall.since}, although a queued merge_group run was green all that time (green now: ${stall.green.map((number) => `#${number}`).join(", ")}); the oldest entry is #${stall.head} (queued ${stall.headQueuedAt}): ${
				stall.headStuck
					? `it is the likely blocker; ${stuckAdvice(stall.head, merges)}`
					: `leave it queued, because its merge_group run is still going or finished within the last ${thresholds.maxQueueStallMinutes} min`
			}`,
		);
	const parts = [
		...(entries.length > 0
			? [
					`${plural(entries.length, "merge-queue entry")} without a merge_group run for over ${thresholds.maxRunlessEntryMinutes} min: ${entries.map((entry) => `#${entry.number}${conflictLabel(entry.number)}`).join(", ")}`,
				]
			: []),
		...(stall
			? [
					`main idle ${stall.idleMinutes} min with green queued groups behind #${stall.head}`,
				]
			: []),
	];
	if (parts.length > 0)
		return { state: "breach", summary: parts.join("; "), evidence };
	return {
		state: "clear",
		summary:
			"every queued entry the queue has built past has a merge_group run, and main moves while groups are green",
		evidence,
	};
}

export function signalM5(
	{ healthReportAt, windowEnd }: Recorded,
	{ maxHealthReportAgeHours: limit }: Thresholds,
): SignalResult {
	if (healthReportAt === undefined)
		return {
			state: "unknown",
			summary: "the newest CI health report was not read",
			evidence: [],
		};
	const ageHours =
		healthReportAt === null
			? Number.POSITIVE_INFINITY
			: (ms(windowEnd) - ms(healthReportAt)) / HOUR_MS;
	const last =
		healthReportAt === null
			? "no CI health report was found"
			: `the newest CI health report is ${ageHours.toFixed(1)} h old`;
	return ageHours > limit
		? {
				state: "breach",
				summary: `${last} (limit ${limit} h)`,
				evidence: [
					"The CI health job reads every other scheduled workflow, so none of them is watched until it reports again. Start it: `gh workflow run ci-health.yml --ref main`",
				],
			}
		: { state: "clear", summary: last, evidence: [] };
}

export function mergeGroupJobsWaiting(
	jobs: readonly HostedJob[],
	now: string,
	thresholds: Thresholds,
): HostedJob[] {
	return jobs
		.filter(
			(job) =>
				job.event === "merge_group" &&
				!job.started &&
				minutesBetween(job.createdAt, now) > thresholds.maxRunnerWaitMinutes,
		)
		.sort((left, right) => ms(left.createdAt) - ms(right.createdAt));
}

export function signalM6(
	{ hostedJobs, windowEnd }: Recorded,
	thresholds: Thresholds,
): SignalResult {
	if (hostedJobs === undefined)
		return {
			state: "unknown",
			summary: "the jobs of active runs were not read",
			evidence: [],
		};
	const { jobs, unreadMergeGroups, unreadPullRequests } = hostedJobs;
	const waiting = mergeGroupJobsWaiting(jobs, windowEnd, thresholds);
	const oldest = waiting[0];
	const limit = thresholds.maxRunnerWaitMinutes;
	if (oldest) {
		const holding = (event: string) =>
			jobs.filter((job) => job.event === event && job.started).length;
		return {
			state: "breach",
			summary: `${plural(waiting.length, "merge-group job")} waiting over ${limit} min for a GitHub-hosted runner, the oldest ${round(minutesBetween(oldest.createdAt, windowEnd))} min, while pull request jobs hold ${unreadPullRequests > 0 ? "at least " : ""}${holding("pull_request")} and merge-group jobs ${holding("merge_group")}`,
			evidence: waiting.map(
				(job) =>
					`"${job.name}" of run ${job.run} has waited since ${job.createdAt}`,
			),
		};
	}
	return unreadMergeGroups > 0
		? {
				state: "unknown",
				summary: `the jobs of ${plural(unreadMergeGroups, "active merge-group run")} were not read`,
				evidence: [],
			}
		: {
				state: "clear",
				summary: `no merge-group job has waited over ${limit} min for a GitHub-hosted runner`,
				evidence: [],
			};
}

export type EvaluateOptions = Readonly<{
	thresholds: Thresholds;
	generatedAt: string;
	requests: number;
	dryRun: boolean;
}>;

export function evaluate(
	recorded: Recorded,
	options: EvaluateOptions,
): MergeFlowReport {
	const metrics = computeMetrics(recorded, options.thresholds);
	const signals = {
		M1: signalM1(metrics, options.thresholds),
		M2: signalM2(metrics, options.thresholds),
		M3: signalM3(metrics, options.thresholds),
		M4: signalM4(metrics, options.thresholds),
		M5: signalM5(recorded, options.thresholds),
		M6: signalM6(recorded, options.thresholds),
	};
	return {
		v: 1,
		repository: recorded.repository,
		windowStart: recorded.windowStart,
		windowEnd: recorded.windowEnd,
		generatedAt: options.generatedAt,
		dryRun: options.dryRun,
		outcome: MERGE_FLOW_SIGNALS.some(
			(signal) => signals[signal].state === "breach",
		)
			? "breach"
			: "clear",
		truncated: recorded.truncated,
		requests: options.requests,
		thresholds: options.thresholds,
		metrics,
		signals,
	};
}

function byEvent(counts: Readonly<Record<string, number>>): string {
	const entries = Object.entries(counts).sort(
		(left, right) => right[1] - left[1],
	);
	return entries.length === 0
		? "none"
		: entries.map(([event, count]) => `${event} ${count}`).join(", ");
}

function minutes(value: number | null): string {
	return value === null ? "n/a" : `${value} min`;
}

export function renderReport(report: MergeFlowReport): string {
	const lines = [
		"## Merge flow",
		"",
		`Window ${report.windowStart} to ${report.windowEnd}${report.truncated ? " (truncated)" : ""}, ${plural(report.requests, "request")}.`,
	];
	if (report.failure) lines.push("", `**Failed:** ${report.failure}`);
	const metrics = report.metrics;
	if (metrics) {
		const { gaps, leadTime, queueTime, queueDwell, removals, stacks, ci } =
			metrics;
		lines.push(
			"",
			"| Metric | Value |",
			"| --- | --- |",
			`| Landed on main | ${metrics.landings} (${metrics.landedPerDay} per day) |`,
			`| Landing gaps | median ${minutes(gaps.medianMinutes)}, p90 ${minutes(gaps.p90Minutes)}, current ${gaps.currentMinutes} min |`,
			`| Gaps over ${report.thresholds.slowGapMinutes} min | ${gaps.slowCount}, ${gaps.slowTotalMinutes} min in all |`,
			`| Lead time (ready to merged) | median ${minutes(leadTime.medianMinutes)}, p90 ${minutes(leadTime.p90Minutes)} |`,
			`| Merge queue time | median ${minutes(queueTime.medianMinutes)}, p90 ${minutes(queueTime.p90Minutes)} over ${queueTime.count} |`,
			`| Queue wait before merge_group | median ${minutes(queueDwell.waitBeforeRun.medianMinutes)}, p90 ${minutes(queueDwell.waitBeforeRun.p90Minutes)} over ${queueDwell.waitBeforeRun.count} |`,
			`| merge_group CI on matched landings | median ${minutes(queueDwell.mergeGroupCi.medianMinutes)}, p90 ${minutes(queueDwell.mergeGroupCi.p90Minutes)} |`,
			`| merge_group run wall clock | median ${minutes(ci.mergeGroupRunWall.medianMinutes)}, p90 ${minutes(ci.mergeGroupRunWall.p90Minutes)} over ${ci.mergeGroupRunWall.count} |`,
			`| Queue entries without a run | ${metrics.runlessEntries.length === 0 ? "none" : metrics.runlessEntries.map((entry) => `#${entry.number} (${entry.waitedMinutes} min)`).join(", ")} |`,
			`| Queue removals | ${removals.merged} landed, ${removals.folded} merged into a stack branch, ${removals.evicted} evicted, ${removals.dequeued} removed by a person |`,
			`| Open stacks | ${stacks.count}${stacks.deepest ? `; deepest #${stacks.deepest.bottom}: ${stacks.deepest.layers} layers, oldest layer #${stacks.deepest.oldestLayer} ${stacks.deepest.oldestLayerAgeHours} h` : ""} |`,
			`| Workflow runs | ${ci.runs}, ${ci.stackLayerRuns} on stack layers (base not main) |`,
			`| Cancelled runs by event | ${byEvent(ci.cancelledByEvent)} |`,
			`| Skipped runs by event | ${byEvent(ci.skippedByEvent)} |`,
		);
	}
	lines.push("", "| Signal | State | Summary |", "| --- | --- | --- |");
	for (const signal of MERGE_FLOW_SIGNALS) {
		const result = report.signals[signal];
		lines.push(
			`| ${signal} ${MERGE_FLOW_SIGNAL_NAMES[signal]} | ${result.state} | ${result.summary} |`,
		);
	}
	return `${lines.join("\n")}\n`;
}

export function issueBody(
	signal: MergeFlowSignal,
	report: MergeFlowReport,
	runUrl: string,
): string {
	const result = report.signals[signal];
	return [
		`**${signal} ${MERGE_FLOW_SIGNAL_NAMES[signal]}**: ${result.summary}`,
		"",
		`Window ${report.windowStart} to ${report.windowEnd}, updated ${report.generatedAt}.${runUrl ? ` Monitor run: ${runUrl}` : ""}`,
		...(result.evidence.length > 0
			? ["", ...result.evidence.map((line) => `- ${line}`)]
			: []),
		"",
		"See docs/ci/health-monitor.md (merge flow) for what this signal means and what to do.",
	].join("\n");
}

export function encodeRecorded(recorded: Recorded): Buffer {
	return gzipSync(`${JSON.stringify(recorded, null, 1)}\n`);
}

export function decodeRecorded(bytes: Buffer): Recorded {
	return JSON.parse(gunzipSync(bytes).toString("utf8")) as Recorded;
}

export function parseThresholds(value: JsonValue | undefined): Thresholds {
	const record = asObject(value);
	const field = (name: keyof Thresholds): number => {
		const number = asNumber(record?.[name]);
		if (number === undefined)
			throw new Error(`merge-flow thresholds lack ${name}`);
		return number;
	};
	return {
		windowHours: field("windowHours"),
		minIntervalMinutes: field("minIntervalMinutes"),
		slowGapMinutes: field("slowGapMinutes"),
		maxLandingGapMinutes: field("maxLandingGapMinutes"),
		maxStackLayers: field("maxStackLayers"),
		maxStackAgeHours: field("maxStackAgeHours"),
		maxQueueDwellP90Minutes: field("maxQueueDwellP90Minutes"),
		maxRunlessEntryMinutes: field("maxRunlessEntryMinutes"),
		maxQueueStallMinutes: field("maxQueueStallMinutes"),
		maxHealthReportAgeHours: field("maxHealthReportAgeHours"),
		maxRunnerWaitMinutes: field("maxRunnerWaitMinutes"),
	};
}

export function exportThresholds(
	cueBinary: string,
	cueFile: string = THRESHOLDS_CUE,
): Thresholds {
	const text = execFileSync(
		cueBinary,
		["export", resolve(cueFile), "-e", "thresholds", "--out", "json"],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	return parseThresholds(parseJson(text));
}

function within(iso: string | undefined, start: string, end: string): boolean {
	return iso !== undefined && ms(iso) >= ms(start) && ms(iso) <= ms(end);
}

export function parseLanded(
	page: JsonValue | undefined,
	start: string,
	end: string,
): MergedPull[] {
	return asList(page).flatMap((entry) => {
		const pull = asObject(entry);
		const number = asNumber(pull?.number);
		const createdAt = asText(pull?.created_at);
		const mergedAt = asText(pull?.merged_at);
		if (
			number === undefined ||
			createdAt === undefined ||
			mergedAt === undefined ||
			!within(mergedAt, start, end)
		)
			return [];
		return [{ number, createdAt, mergedAt }];
	});
}

export function parseOpen(
	page: JsonValue | undefined,
	repository: string,
): OpenPull[] {
	return asList(page).flatMap((entry) => {
		const pull = asObject(entry);
		const number = asNumber(pull?.number);
		const base = asText(asObject(pull?.base)?.ref);
		const head = asObject(pull?.head);
		const headRef = asText(head?.ref);
		const createdAt = asText(pull?.created_at);
		if (
			number === undefined ||
			base === undefined ||
			headRef === undefined ||
			createdAt === undefined
		)
			return [];
		const sameRepository =
			asText(asObject(head?.repo)?.full_name)?.toLowerCase() ===
			repository.toLowerCase();
		return [
			{
				number,
				base,
				head: sameRepository ? headRef : `${number}:${headRef}`,
				draft: pull?.draft === true,
				createdAt,
			},
		];
	});
}

export function landingTimes(
	events: readonly JsonValue[],
	mergedAt: string,
): LandingTimes {
	let readyAt: string | null = null;
	let queuedAt: string | null = null;
	for (const entry of events) {
		const event = asObject(entry);
		const at = asText(event?.created_at);
		if (at === undefined || ms(at) > ms(mergedAt)) continue;
		const kind = asText(event?.event);
		if (kind === "ready_for_review" && readyAt === null) readyAt = at;
		if (
			kind === "added_to_merge_queue" &&
			(queuedAt === null || ms(at) > ms(queuedAt))
		)
			queuedAt = at;
	}
	return { readyAt, queuedAt };
}

export function parseRemovals(
	page: JsonValue | undefined,
	start: string,
	end: string,
): QueueRemoval[] {
	return asList(page).flatMap((entry) => {
		const event = asObject(entry);
		const at = asText(event?.created_at);
		const issue = asObject(event?.issue);
		const number = asNumber(issue?.number);
		if (
			asText(event?.event) !== "removed_from_merge_queue" ||
			number === undefined ||
			!within(at, start, end) ||
			at === undefined
		)
			return [];
		return [
			{
				number,
				at,
				byBot: asText(asObject(event?.actor)?.type) === "Bot",
				mergedAt: asText(asObject(issue?.pull_request)?.merged_at) ?? null,
			},
		];
	});
}

const ENQUEUED = ["added_to_merge_queue"];
const BECAME_LANDABLE = [
	"ready_for_review",
	"base_ref_changed",
	"automatic_base_change_succeeded",
];

function parsePullEvents(
	page: JsonValue | undefined,
	kinds: readonly string[],
	start: string,
	end: string,
): PullEvent[] {
	return asList(page).flatMap((entry) => {
		const event = asObject(entry);
		const at = asText(event?.created_at);
		const number = asNumber(asObject(event?.issue)?.number);
		if (
			!kinds.includes(asText(event?.event) ?? "") ||
			number === undefined ||
			at === undefined ||
			!within(at, start, end)
		)
			return [];
		return [{ number, at }];
	});
}

export function parseEnqueues(
	page: JsonValue | undefined,
	start: string,
	end: string,
): PullEvent[] {
	return parsePullEvents(page, ENQUEUED, start, end);
}

export function parseLandable(
	page: JsonValue | undefined,
	start: string,
	end: string,
): PullEvent[] {
	return parsePullEvents(page, BECAME_LANDABLE, start, end);
}

export function withLandableSince(
	open: readonly OpenPull[],
	landable: readonly PullEvent[],
): OpenPull[] {
	return open.map((pull) => {
		const since = landable
			.filter((event) => event.number === pull.number)
			.map((event) => event.at)
			.reduce(later, pull.createdAt);
		return since === pull.createdAt ? pull : { ...pull, landableSince: since };
	});
}

export function parseRunRecords(page: JsonValue | undefined): RunRecord[] {
	return asList(asObject(page)?.workflow_runs).flatMap((entry) => {
		const run = asObject(entry);
		const event = asText(run?.event);
		if (event === undefined) return [];
		const completed = asText(run?.status) === "completed";
		const completedAt = completed ? asText(run?.updated_at) : undefined;
		return [
			{
				event,
				conclusion: asText(run?.conclusion) ?? asText(run?.status) ?? "",
				branch: asText(run?.head_branch) ?? "",
				createdAt: asText(run?.created_at) ?? "",
				completedAt,
				activeId: completed ? undefined : asNumber(run?.id),
				baseRefs: asList(run?.pull_requests).flatMap((pull) => {
					const ref = asText(asObject(asObject(pull)?.base)?.ref);
					return ref === undefined ? [] : [ref];
				}),
			},
		];
	});
}

type Budget = Readonly<{ left: () => boolean }>;

type PullEvents = Readonly<{
	coveredSince: string;
	of: (number: number) => readonly JsonValue[];
}>;

export function pullEvents(newestFirst: readonly JsonValue[]): PullEvents {
	const byPull = new Map<number, JsonValue[]>();
	for (const entry of [...newestFirst].reverse()) {
		const number = asNumber(asObject(asObject(entry)?.issue)?.number);
		if (number === undefined) continue;
		const events = byPull.get(number);
		if (events) events.push(entry);
		else byPull.set(number, [entry]);
	}
	return {
		coveredSince:
			asText(asObject(newestFirst.at(-1))?.created_at) ??
			new Date(8.64e15).toISOString(),
		of: (number) => byPull.get(number) ?? [],
	};
}

async function readLanded(
	http: Http,
	repository: string,
	start: string,
	end: string,
	budget: Budget,
	known: PullEvents,
): Promise<Readonly<{ landed: LandedPull[]; truncated: boolean }>> {
	const merged: MergedPull[] = [];
	let truncated = true;
	for (let page = 1; budget.left(); page++) {
		const document = await http.github(
			`/repos/${repository}/pulls?state=closed&base=${MAIN_BRANCH}&sort=updated&direction=desc&per_page=${PAGE_SIZE}&page=${page}`,
		);
		const rows = asList(document);
		merged.push(...parseLanded(document, start, end));
		const oldest = asText(asObject(rows.at(-1))?.updated_at);
		if (rows.length < PAGE_SIZE || (oldest && ms(oldest) < ms(start))) {
			truncated = false;
			break;
		}
	}
	const landed: LandedPull[] = [];
	let cursor = 0;
	await Promise.all(
		Array.from({ length: EVENT_READ_CONCURRENCY }, async () => {
			for (;;) {
				const pull = merged[cursor++];
				if (!pull) return;
				if (ms(pull.createdAt) > ms(known.coveredSince)) {
					landed.push({
						...pull,
						...landingTimes(known.of(pull.number), pull.mergedAt),
					});
					continue;
				}
				if (!budget.left()) {
					truncated = true;
					landed.push({ ...pull, readyAt: null, queuedAt: null });
					continue;
				}
				const events = asList(
					await http.github(
						`/repos/${repository}/issues/${pull.number}/events?per_page=${PAGE_SIZE}`,
					),
				);
				landed.push({ ...pull, ...landingTimes(events, pull.mergedAt) });
			}
		}),
	);
	return {
		landed: landed.sort((left, right) => left.number - right.number),
		truncated,
	};
}

async function readOpen(
	http: Http,
	repository: string,
	budget: Budget,
): Promise<Readonly<{ open: OpenPull[]; truncated: boolean }>> {
	const open: OpenPull[] = [];
	for (let page = 1; budget.left(); page++) {
		const document = await http.github(
			`/repos/${repository}/pulls?state=open&per_page=${PAGE_SIZE}&page=${page}`,
		);
		open.push(...parseOpen(document, repository));
		if (asList(document).length < PAGE_SIZE) return { open, truncated: false };
	}
	return { open, truncated: true };
}

async function readQueueEvents(
	http: Http,
	repository: string,
	start: string,
	end: string,
	budget: Budget,
): Promise<
	Readonly<{
		removals: QueueRemoval[];
		enqueues: PullEvent[];
		landable: PullEvent[];
		events: PullEvents;
		truncated: boolean;
	}>
> {
	const removals: QueueRemoval[] = [];
	const enqueues: PullEvent[] = [];
	const landable: PullEvent[] = [];
	const read: JsonValue[] = [];
	for (let page = 1; page <= MAX_EVENT_PAGES && budget.left(); page++) {
		const document = await http.github(
			`/repos/${repository}/issues/events?per_page=${PAGE_SIZE}&page=${page}`,
		);
		const rows = asList(document);
		read.push(...rows);
		removals.push(...parseRemovals(document, start, end));
		enqueues.push(...parseEnqueues(document, start, end));
		landable.push(...parseLandable(document, start, end));
		const oldest = asText(asObject(rows.at(-1))?.created_at);
		if (rows.length < PAGE_SIZE || (oldest && ms(oldest) < ms(start)))
			return {
				removals,
				enqueues,
				landable,
				events: pullEvents(read),
				truncated: false,
			};
	}
	return {
		removals,
		enqueues,
		landable,
		events: pullEvents(read),
		truncated: true,
	};
}

async function readRuns(
	http: Http,
	repository: string,
	start: string,
	end: string,
	budget: Budget,
): Promise<Readonly<{ runs: RunRecord[]; truncated: boolean }>> {
	const runs: RunRecord[] = [];
	let truncated = false;
	const slices = Math.ceil((ms(end) - ms(start)) / RUN_SLICE_MS);
	for (let slice = slices - 1; slice >= 0; slice--) {
		const sliceStart = ms(start) + slice * RUN_SLICE_MS;
		const from = new Date(sliceStart).toISOString();
		const to = new Date(
			Math.min(sliceStart + RUN_SLICE_MS - 1000, ms(end)),
		).toISOString();
		let complete = false;
		for (
			let page = 1;
			page <= MAX_RUN_PAGES_PER_SLICE && budget.left();
			page++
		) {
			const document = await http.github(
				`/repos/${repository}/actions/runs?created=${from}..${to}&per_page=${PAGE_SIZE}&page=${page}`,
			);
			const records = parseRunRecords(document);
			runs.push(...records);
			if (records.length < PAGE_SIZE) {
				complete = true;
				break;
			}
		}
		if (!complete) truncated = true;
	}
	return { runs, truncated };
}

export async function readRecorded(
	http: Http,
	repository: string,
	start: string,
	end: string,
	maxRequests: number,
): Promise<Recorded> {
	const budget: Budget = { left: () => http.requests() < maxRequests };
	const open = await readOpen(http, repository, budget);
	const queue = await readQueueEvents(http, repository, start, end, budget);
	const landed = await readLanded(
		http,
		repository,
		start,
		end,
		budget,
		queue.events,
	);
	const runs = await readRuns(http, repository, start, end, budget);
	return {
		repository,
		windowStart: start,
		windowEnd: end,
		landed: landed.landed,
		open: withLandableSince(open.open, queue.landable),
		removals: queue.removals,
		enqueues: queue.enqueues,
		runs: runs.runs,
		truncated:
			open.truncated || landed.truncated || queue.truncated || runs.truncated,
	};
}

export function parseHostedJobs(
	page: JsonValue | undefined,
	event: string,
	run: number,
): HostedJob[] {
	return asList(asObject(page)?.jobs).flatMap((entry) => {
		const job = asObject(entry);
		const status = asText(job?.status);
		const createdAt = asText(job?.created_at);
		if (
			createdAt === undefined ||
			(status !== "queued" && status !== "in_progress") ||
			!asList(job?.labels).some((label) => asText(label)?.startsWith("ubuntu-"))
		)
			return [];
		return [
			{
				event,
				run,
				name: asText(job?.name) ?? "",
				createdAt,
				started: status === "in_progress",
			},
		];
	});
}

export async function withHostedJobs(
	http: Http,
	recorded: Recorded,
	thresholds: Thresholds,
	maxRequests: number,
): Promise<Recorded> {
	const jobs: HostedJob[] = [];
	const readJobs = async (event: string): Promise<number> => {
		const active = recorded.runs.flatMap((run) =>
			run.event === event && run.activeId !== undefined ? [run.activeId] : [],
		);
		let read = 0;
		for (const run of active) {
			if (http.requests() >= maxRequests) break;
			const page = await http.github(
				`/repos/${recorded.repository}/actions/runs/${run}/jobs?per_page=${PAGE_SIZE}`,
			);
			jobs.push(...parseHostedJobs(page, event, run));
			read += 1;
		}
		return active.length - read;
	};
	const unreadMergeGroups = await readJobs("merge_group");
	const starved =
		mergeGroupJobsWaiting(jobs, recorded.windowEnd, thresholds).length > 0;
	const unreadPullRequests = starved ? await readJobs("pull_request") : 0;
	return {
		...recorded,
		hostedJobs: { jobs, unreadMergeGroups, unreadPullRequests },
	};
}

export async function withEntryMerges(
	http: Http,
	recorded: Recorded,
	thresholds: Thresholds,
	conflictingFiles: ConflictingFiles,
): Promise<Recorded> {
	const stuck = stuckEntries(recorded, thresholds);
	return {
		...recorded,
		entryMerges: await readEntryMerges(
			http,
			recorded.repository,
			[...stuck].map(([number, queuedAt]) => ({
				number,
				ahead: builtAhead(recorded, stuck, queuedAt),
			})),
			conflictingFiles,
		),
	};
}

export async function commentOnConflicts(
	http: Http,
	report: MergeFlowReport,
	stuck: ReadonlyMap<number, string>,
): Promise<string[]> {
	const lines: string[] = [];
	for (const merge of report.metrics?.entryMerges ?? []) {
		const queuedAt = stuck.get(merge.number);
		if (merge.state !== "conflicts" || queuedAt === undefined) continue;
		try {
			const posted = await commentOnConflict(http, report.repository, {
				...merge,
				queuedAt,
			});
			lines.push(
				`#${merge.number}: ${posted ? "commented on" : "already commented on"} its conflict with ${merge.ahead === null ? "main" : `#${merge.ahead}`}`,
			);
		} catch (error) {
			lines.push(
				`::warning title=queue conflict comment failed::#${merge.number}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return lines;
}

export async function lastReportAt(
	http: Http,
	repository: string,
	artifact: string,
): Promise<string | undefined> {
	const page = await http.github(
		`/repos/${repository}/actions/artifacts?name=${artifact}&per_page=1`,
	);
	return asText(asObject(asList(asObject(page)?.artifacts)[0])?.created_at);
}

export async function syncIssues(
	http: Http,
	repository: string,
	report: MergeFlowReport,
	options: IssueOptions,
): Promise<string[]> {
	return syncSignalIssues(
		http,
		repository,
		MERGE_FLOW_SIGNALS.map((signal) => {
			const { state, summary } = report.signals[signal];
			return {
				signal,
				state,
				summary,
				body: issueBody(signal, report, options.runUrl),
			};
		}),
		options,
	);
}

function repositoryFrom(env: NodeJS.ProcessEnv): string {
	if (env.GITHUB_REPOSITORY) return env.GITHUB_REPOSITORY;
	const url = execFileSync("git", ["remote", "get-url", "origin"], {
		encoding: "utf8",
	}).trim();
	const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
	if (!match?.[1]) throw new Error("set GITHUB_REPOSITORY (owner/name)");
	return match[1];
}

const execFileAsync = promisify(execFile);

export function ghCliHttp(): Http {
	let count = 0;
	return {
		token: "",
		requests: () => count,
		allowance: () => undefined,
		raw: () => Promise.reject(new Error("gh api transport reads no raw URLs")),
		async github(path, request) {
			count += 1;
			const child = execFileAsync(
				"gh",
				[
					"api",
					`--method=${request?.method ?? "GET"}`,
					...(request ? ["--input=-"] : []),
					"--",
					path.slice(1),
				],
				{
					encoding: "utf8",
					maxBuffer: 64 * 1024 * 1024,
				},
			);
			if (request) child.child.stdin?.end(request.body);
			const { stdout } = await child;
			return parseJson(stdout);
		},
	};
}

function option(argv: readonly string[], name: string): string | undefined {
	const index = argv.indexOf(name);
	return index >= 0 ? argv[index + 1] : undefined;
}

const NOT_COMPUTED: SignalResult = {
	state: "unknown",
	summary: "not computed",
	evidence: [],
};

export type MainIo = Readonly<{
	fetch: typeof fetch;
	now: () => number;
	log: (line: string) => void;
	thresholds: () => Thresholds;
	conflicts: (repository: string, token: string) => ConflictingFiles;
}>;

const defaultIo = (env: NodeJS.ProcessEnv): MainIo => ({
	fetch,
	now: Date.now,
	log: (line) => console.log(line),
	thresholds: () =>
		exportThresholds(
			inputOrDefault(
				"HOBO_CUE_BIN",
				readEnvironment(env, "HOBO_CUE_BIN", checkInputText),
				"cue",
			),
		),
	conflicts: (repository, token) =>
		gitConflicts(`https://github.com/${repository}.git`, token),
});

export async function main(
	argv: readonly string[] = process.argv.slice(2),
	env: NodeJS.ProcessEnv = process.env,
	io: MainIo = defaultIo(env),
): Promise<number> {
	const nowMs = io.now();
	const generatedAt = new Date(nowMs).toISOString();
	const dryRun =
		argv.includes("--dry-run") || env.MERGE_FLOW_DRY_RUN === "true";
	const thresholds = io.thresholds();
	const replay = option(argv, "--replay");
	const record = option(argv, "--record");
	const repository = replay ? "" : repositoryFrom(env);
	const access = githubApiAccess(env);
	const http =
		access.token !== undefined || replay
			? createHttp({
					token: access.token ?? "",
					apiUrl: access.apiUrl,
					fetch: io.fetch,
					reader: "merge-flow",
				})
			: ghCliHttp();
	const reading = givingWay(http, io.now);
	const windowStart = new Date(
		nowMs - thresholds.windowHours * HOUR_MS,
	).toISOString();
	let report: MergeFlowReport;
	let stuck = new Map<number, string>();
	try {
		if (
			!replay &&
			!dryRun &&
			env.GITHUB_EVENT_NAME === "workflow_run" &&
			thresholds.minIntervalMinutes > 0
		) {
			const last = await lastReportAt(http, repository, ARTIFACT_NAME);
			if (
				last &&
				nowMs - ms(last) < thresholds.minIntervalMinutes * MINUTE_MS
			) {
				io.log(
					`merge flow measured at ${last}, less than ${thresholds.minIntervalMinutes} min ago; skipped`,
				);
				return 0;
			}
		}
		const recorded = replay
			? decodeRecorded(readFileSync(replay))
			: await withEntryMerges(
					reading,
					{
						healthReportAt:
							(await lastReportAt(reading, repository, HEALTH_ARTIFACT_NAME)) ??
							null,
						...(await withHostedJobs(
							reading,
							await readRecorded(
								reading,
								repository,
								windowStart,
								generatedAt,
								MAX_READS - RESERVED_FOR_JOBS,
							),
							thresholds,
							MAX_READS,
						)),
					},
					thresholds,
					io.conflicts(repository, access.token ?? ""),
				);
		stuck = stuckEntries(recorded, thresholds);
		if (record) writeFileSync(record, encodeRecorded(recorded));
		report = evaluate(recorded, {
			thresholds,
			generatedAt,
			requests: http.requests(),
			dryRun: dryRun || replay !== undefined,
		});
	} catch (error) {
		report = {
			v: 1,
			repository,
			windowStart,
			windowEnd: generatedAt,
			generatedAt,
			dryRun,
			outcome: "failed",
			failure:
				error instanceof GithubThrottled
					? `rate limited: ${error.message}`
					: error instanceof Error
						? error.message
						: String(error),
			truncated: false,
			requests: http.requests(),
			thresholds,
			signals: {
				M1: NOT_COMPUTED,
				M2: NOT_COMPUTED,
				M3: NOT_COMPUTED,
				M4: NOT_COMPUTED,
				M5: NOT_COMPUTED,
				M6: NOT_COMPUTED,
			},
		};
	}
	const markdown = renderReport(report);
	io.log(markdown);
	logAllowance(http, "merge-flow", io.log);
	writeFileSync(
		env.MERGE_FLOW_REPORT_PATH || REPORT_FILE,
		`${JSON.stringify(report, null, 2)}\n`,
	);
	if (env.GITHUB_STEP_SUMMARY)
		appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
	if (report.outcome === "failed") return 2;
	if (report.dryRun) {
		io.log("dry run: no issue written");
		return 0;
	}
	const runUrl =
		env.GITHUB_RUN_ID && env.GITHUB_SERVER_URL
			? `${env.GITHUB_SERVER_URL}/${repository}/actions/runs/${env.GITHUB_RUN_ID}`
			: "";
	try {
		for (const line of await syncIssues(http, repository, report, {
			assignee: env.CI_HEALTH_ASSIGNEE ?? "",
			runUrl,
		}))
			io.log(line);
	} catch (error) {
		io.log(
			`could not sync issues: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 2;
	}
	for (const line of await commentOnConflicts(http, report, stuck))
		io.log(line);
	return report.outcome === "breach" ? 1 : 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href)
	process.exitCode = await main();
