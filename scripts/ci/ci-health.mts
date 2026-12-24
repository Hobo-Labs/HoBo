#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { inflateRawSync } from "node:zlib";
import {
	type GithubAllowance,
	GithubThrottled,
	githubAllowance,
	githubThrottle,
} from "#hobo/ci-core/stranded-sweep";
import {
	checkInputText,
	checkPositiveInteger,
	inputOrDefault,
	readEnvironment,
} from "../lib/input-schemas.mts";
import {
	AllowanceKept,
	allowanceNotice,
	assertMayRead,
	READERS,
	type ReaderName,
} from "./github-allowance.mts";
import { reportsRunnerDisconnect } from "./runner-routing.mts";

export const SIGNALS = ["H1", "H6", "H8", "H11"] as const;
export type Signal = (typeof SIGNALS)[number];

export const SIGNAL_NAMES = {
	H1: "routing did not run",
	H6: "stall",
	H8: "paid minutes",
	H11: "relay stale",
} as const satisfies Readonly<Record<Signal, string>>;

const PAGE_SIZE = 100;
const MAX_RUN_PAGES = 10;
const MAX_JOB_PAGES = 3;
const JOB_READ_CONCURRENCY = 4;
export const MAX_RUNS = PAGE_SIZE * MAX_RUN_PAGES;
export const REQUEST_BUDGET = READERS["ci-health"].requestsPerRun;
const WINDOW_REQUEST_BUDGET = REQUEST_BUDGET - 24;
export const DEFAULT_WINDOW_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_STALL_MINUTES = 30;
export const DEFAULT_PAID_MINUTES_PER_WINDOW = 150;
export const REQUEST_TIMEOUT_MS = 15_000;
const GITHUB_READ_RETRY_LIMIT = 5;
const GITHUB_READ_RETRY_DELAY_MS = 250;
const GITHUB_TRANSIENT_STATUSES: ReadonlySet<number> = new Set([
	500, 502, 503, 504,
]);

export const ARTIFACT_NAME = "ci-health-report";
export const REPORT_FILE = "ci-health-report.json";
export const ISSUE_LABEL = "ci-health";
export const RELAY_INPUTS_FILE = "relay-inputs.json";

export const ROUTE_JOB = "Route runners";
export const PLAN_JOB = "Main workspace plan";
export const STALL_EXCLUDED_JOBS: ReadonlySet<string> = new Set([
	"Main full gate",
]);
export const PAID_EXCLUDED_JOBS: ReadonlySet<string> = new Set([
	ROUTE_JOB,
	"local box enrolled",
	"HoBo release PR gate (required)",
	"CI health",
	"Merge flow",
	"Dependency health",
]);
export const RUNNER_LABELS: ReadonlySet<string> = new Set([
	"hobo",
	"hobo-trunk",
]);
export const STANDARD_HOSTED_LABELS: ReadonlySet<string> = new Set([
	"macos-15",
	"macos-15-intel",
	"macos-26",
	"macos-26-intel",
	"macos-latest",
	"ubuntu-22.04",
	"ubuntu-22.04-arm",
	"ubuntu-24.04",
	"ubuntu-24.04-arm",
	"ubuntu-26.04",
	"ubuntu-26.04-arm",
	"ubuntu-latest",
	"ubuntu-slim",
	"windows-11-arm",
	"windows-11-vs2026-arm",
	"windows-2022",
	"windows-2025",
	"windows-2025-vs2026",
	"windows-latest",
	"xcode-27",
]);
const HOSTED_IMAGE_LABEL = /^(?:macos|ubuntu|windows|xcode)-/u;
const HOSTED_RUNNER_NAME = /^GitHub Actions \d+$/u;

export const NOTICE_TITLE = "hobo-ci-route";
export const FALLBACK_TITLE = "hobo-ci-route-fallback";

export type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| JsonObject;
export interface JsonObject {
	readonly [key: string]: JsonValue;
}

const tagOf = Object.prototype.toString;

export function asObject(value: JsonValue | undefined): JsonObject | undefined {
	return tagOf.call(value) === "[object Object]"
		? (value as JsonObject)
		: undefined;
}
export function asText(value: JsonValue | undefined): string | undefined {
	return tagOf.call(value) === "[object String]"
		? (value as string)
		: undefined;
}
export function asNumber(value: JsonValue | undefined): number | undefined {
	return tagOf.call(value) === "[object Number]"
		? (value as number)
		: undefined;
}
export function asList(value: JsonValue | undefined): readonly JsonValue[] {
	return Array.isArray(value) ? value : [];
}

export function parseJson(text: string): JsonValue | undefined {
	try {
		return JSON.parse(text) as JsonValue;
	} catch {
		return undefined;
	}
}

export type WorkflowRun = Readonly<{
	id: number;
	htmlUrl: string;
	createdAt: string;
	ranNothingWatched: boolean;
}>;

export type WorkflowJob = Readonly<{
	id: number;
	name: string;
	status: string;
	conclusion: string;
	labels: readonly string[];
	runnerName: string;
	htmlUrl: string;
	createdAt: string;
	startedAt: string;
	completedAt: string;
}>;

export type Annotation = Readonly<{
	level: string;
	title: string;
	message: string;
}>;

export type RelayFreshness =
	| Readonly<{
			kind: "known";
			served: string;
			branch: string;
			behindBy: number;
			relayFiles: readonly string[];
	  }>
	| Readonly<{ kind: "unknown"; why: string }>;

export type RunPages = Readonly<{
	run: WorkflowRun;
	jobs: readonly WorkflowJob[];
	annotations: ReadonlyMap<number, readonly Annotation[]>;
}>;

export type WindowData = Readonly<{
	runs: readonly RunPages[];
	relay: RelayFreshness;
	visibility: Visibility;
}>;

const HOSTED_WAKEUP_WORKFLOWS: ReadonlySet<string> = new Set([
	".github/workflows/ci-health.yml",
	".github/workflows/merge-queue-reaper.yml",
]);

function ranNothingWatched(run: JsonObject | undefined): boolean {
	const conclusion = asText(run?.conclusion);
	return (
		conclusion === "skipped" ||
		(conclusion === "cancelled" &&
			HOSTED_WAKEUP_WORKFLOWS.has(asText(run?.path) ?? ""))
	);
}

export function parseRuns(page: JsonValue | undefined): WorkflowRun[] {
	return asList(asObject(page)?.workflow_runs).flatMap((entry) => {
		const run = asObject(entry);
		const id = asNumber(run?.id);
		if (id === undefined) return [];
		return [
			{
				id,
				htmlUrl: asText(run?.html_url) ?? `run ${id}`,
				createdAt: asText(run?.created_at) ?? "",
				ranNothingWatched: ranNothingWatched(run),
			},
		];
	});
}

export function parseJobs(page: JsonValue | undefined): WorkflowJob[] {
	return asList(asObject(page)?.jobs).flatMap((entry) => {
		const job = asObject(entry);
		const id = asNumber(job?.id);
		if (id === undefined) return [];
		return [
			{
				id,
				name: asText(job?.name) ?? "",
				status: asText(job?.status) ?? "",
				conclusion: asText(job?.conclusion) ?? "",
				labels: asList(job?.labels).flatMap((label) => asText(label) ?? []),
				runnerName: asText(job?.runner_name) ?? "",
				htmlUrl: asText(job?.html_url) ?? "",
				createdAt: asText(job?.created_at) ?? "",
				startedAt: asText(job?.started_at) ?? "",
				completedAt: asText(job?.completed_at) ?? "",
			},
		];
	});
}

export function parseAnnotations(page: JsonValue | undefined): Annotation[] {
	return asList(page).flatMap((entry) => {
		const annotation = asObject(entry);
		const message = asText(annotation?.message);
		if (message === undefined) return [];
		return [
			{
				level: asText(annotation?.annotation_level) ?? "",
				title: asText(annotation?.title) ?? "",
				message,
			},
		];
	});
}

export type SignalState = "breach" | "clear" | "unknown";

export type SignalResult = Readonly<{
	state: SignalState;
	summary: string;
	evidence: readonly string[];
}>;

export type RouteNotice = Readonly<{
	tier: string;
	why: string;
	refusedBy: "queue" | "none";
}>;

export type Refusal = "pin" | "fleet" | "fallback" | "unrouted";

export type RefusalMinutes = {
	pin: number;
	fleet: number;
	fallback: number;
	unrouted: number;
};

export type HostedMinutes = Readonly<{
	total: number;
	byRefusal: RefusalMinutes;
}>;

export type Visibility = "public" | "private" | "unread";

export type Signals = Readonly<{
	H1: SignalResult;
	H6: SignalResult;
	H8: SignalResult;
	H11: SignalResult;
}>;

export type HealthReport = Readonly<{
	v: 1;
	repository: string;
	windowStart: string;
	windowEnd: string;
	generatedAt: string;
	dryRun: boolean;
	outcome: "clear" | "breach" | "failed";
	failure: string;
	truncated: boolean;
	runs: number;
	requests: number;
	signals: Signals;
	paidMinutes: HostedMinutes;
	freeHostedMinutes: HostedMinutes;
}>;

export type Thresholds = Readonly<{
	stallMinutes: number;
	paidMinutesPerWindow: number;
}>;

export type PreviousReport = Readonly<{
	windowEnd: string;
}>;

function ms(iso: string): number | undefined {
	const value = Date.parse(iso);
	return Number.isFinite(value) ? value : undefined;
}

function cap(lines: readonly string[]): string[] {
	return lines.slice(0, 10);
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function parseRouteNotice(message: string): RouteNotice | undefined {
	const record = asObject(parseJson(message));
	const tier = asText(record?.tier);
	const why = asText(record?.why);
	const refusedBy = asText(record?.refusedBy);
	if (
		asNumber(record?.v) !== 3 ||
		tier === undefined ||
		why === undefined ||
		(refusedBy !== "queue" && refusedBy !== "none")
	)
		return undefined;
	return { tier, why, refusedBy };
}

export function routeCheckRuns(
	jobs: readonly WorkflowJob[],
): readonly WorkflowJob[] {
	return jobs.filter(
		(job) =>
			(job.name === ROUTE_JOB || job.name === PLAN_JOB) &&
			job.status === "completed" &&
			job.conclusion !== "skipped",
	);
}

export type RouteEvidence = Readonly<{
	run: WorkflowRun;
	notices: readonly RouteNotice[];
	fallbacks: readonly string[];
	routingFailures: readonly string[];
}>;

export function routeEvidence(pages: RunPages): RouteEvidence {
	const notices: RouteNotice[] = [];
	const fallbacks: string[] = [];
	const routingFailures = pages.jobs
		.filter(
			(job) =>
				/(?:^| \/ )relay-[\w-]+ \/ RelayRunner$/u.test(job.name) &&
				job.status === "completed" &&
				(job.conclusion === "failure" || job.conclusion === "timed_out"),
		)
		.map(
			(job) =>
				`${job.htmlUrl || pages.run.htmlUrl}: ${job.name} finished with ${job.conclusion}`,
		);
	const checks = [...routeCheckRuns(pages.jobs)].sort(
		(a, b) => Number(b.name === ROUTE_JOB) - Number(a.name === ROUTE_JOB),
	);
	for (const job of checks) {
		const annotations = pages.annotations.get(job.id) ?? [];
		const decisions = annotations.flatMap((annotation) => {
			if (annotation.title !== NOTICE_TITLE) return [];
			const notice = parseRouteNotice(annotation.message);
			return notice ? [notice] : [];
		});
		notices.push(...decisions);
		const warnings = annotations
			.filter((annotation) => annotation.title === FALLBACK_TITLE)
			.map((annotation) => annotation.message);
		fallbacks.push(...warnings);
		if (!decisions.some((notice) => notice.refusedBy === "queue"))
			routingFailures.push(
				...warnings.map((warning) => `${pages.run.htmlUrl}: ${warning}`),
			);
	}
	return { run: pages.run, notices, fallbacks, routingFailures };
}

export function signalH1(evidence: readonly RouteEvidence[]): SignalResult {
	const hits = evidence.filter((entry) => entry.routingFailures.length > 0);
	const count = hits.reduce(
		(sum, entry) => sum + entry.routingFailures.length,
		0,
	);
	if (count === 0)
		return { state: "clear", summary: "no routing failures", evidence: [] };
	return {
		state: "breach",
		summary: `${plural(count, "routing failure")} in ${plural(hits.length, "run")}`,
		evidence: cap(hits.flatMap((entry) => entry.routingFailures)),
	};
}

export function waitedMs(job: WorkflowJob, nowMs: number): number | undefined {
	if (job.conclusion === "skipped") return undefined;
	const created = ms(job.createdAt);
	if (created === undefined) return undefined;
	let end: number | undefined = nowMs;
	if (job.runnerName) end = ms(job.startedAt);
	else if (job.status === "completed") end = ms(job.completedAt);
	return end === undefined ? undefined : Math.max(0, end - created);
}

function failedLocalRunnerJob(job: WorkflowJob): boolean {
	return (
		job.runnerName.startsWith("hobo-local-") && job.conclusion === "failure"
	);
}

export function signalH6(
	runs: readonly RunPages[],
	nowMs: number,
	stallMinutes: number,
): SignalResult {
	const limitMs = stallMinutes * 60_000;
	const stalls: string[] = [];
	const disconnects: string[] = [];
	for (const pages of runs)
		for (const job of pages.jobs) {
			if (
				failedLocalRunnerJob(job) &&
				pages.annotations
					.get(job.id)
					?.some((annotation) => reportsRunnerDisconnect(annotation.message))
			)
				disconnects.push(
					`${job.htmlUrl || pages.run.htmlUrl}: ${job.name} lost communication on ${job.runnerName}`,
				);
			if (STALL_EXCLUDED_JOBS.has(job.name)) continue;
			if (!job.labels.some((label) => RUNNER_LABELS.has(label))) continue;
			const waited = waitedMs(job, nowMs);
			if (waited === undefined || waited <= limitMs) continue;
			stalls.push(
				`${job.htmlUrl || pages.run.htmlUrl}: ${job.name} waited ${Math.round(waited / 60_000)} min for ${job.labels.join(",")}`,
			);
		}
	if (stalls.length === 0 && disconnects.length === 0)
		return {
			state: "clear",
			summary: `no fleet job waited more than ${stallMinutes} min`,
			evidence: [],
		};
	const summary: string[] = [];
	if (stalls.length)
		summary.push(
			`${plural(stalls.length, "fleet job")} waited more than ${stallMinutes} min`,
		);
	if (disconnects.length)
		summary.push(`${plural(disconnects.length, "local runner disconnect")}`);
	return {
		state: "breach",
		summary: summary.join(", "),
		evidence: cap([...disconnects, ...stalls]),
	};
}

export function runRefusal(entry: RouteEvidence): Refusal {
	if (entry.fallbacks.length > 0) return "fallback";
	const last = entry.notices.at(-1);
	if (!last) return "unrouted";
	if (last.refusedBy !== "none") return "fallback";
	if (last.why === "pinned") return "pin";
	return last.tier === "github" ? "fallback" : "fleet";
}

export function hostedRunner(
	job: WorkflowJob,
): "standard" | "larger" | undefined {
	const standard = job.labels.some((label) =>
		STANDARD_HOSTED_LABELS.has(label),
	);
	if (HOSTED_RUNNER_NAME.test(job.runnerName))
		return standard ? "standard" : "larger";
	return !standard && job.labels.some((label) => HOSTED_IMAGE_LABEL.test(label))
		? "larger"
		: undefined;
}

export function hostedMinutes(job: WorkflowJob): number {
	if (PAID_EXCLUDED_JOBS.has(job.name) || !hostedRunner(job)) return 0;
	const started = ms(job.startedAt);
	const completed = ms(job.completedAt);
	if (started === undefined || completed === undefined) return 0;
	return Math.ceil(Math.max(0, completed - started) / 60_000);
}

export type PaidMinutesResult = Readonly<{
	result: SignalResult;
	paid: HostedMinutes;
	free: HostedMinutes;
}>;

const noMinutes = (): RefusalMinutes => ({
	pin: 0,
	fleet: 0,
	fallback: 0,
	unrouted: 0,
});

function totalled(byRefusal: RefusalMinutes): HostedMinutes {
	return {
		total: Object.values(byRefusal).reduce((sum, value) => sum + value, 0),
		byRefusal,
	};
}

function minutesText(minutes: HostedMinutes): string {
	return Object.entries(minutes.byRefusal)
		.filter(([, value]) => value > 0)
		.map(([refusal, value]) => `${refusal} ${value}`)
		.join(", ");
}

export function signalH8(
	runs: readonly RunPages[],
	limit: number,
	visibility: Visibility,
): PaidMinutesResult {
	const paidBy = noMinutes();
	const freeBy = noMinutes();
	const paidJobs: { minutes: number; evidence: string }[] = [];
	for (const pages of runs) {
		const refusal = runRefusal(routeEvidence(pages));
		for (const job of pages.jobs) {
			const minutes = hostedMinutes(job);
			if (minutes === 0) continue;
			if (visibility === "public" && hostedRunner(job) === "standard") {
				freeBy[refusal] += minutes;
				continue;
			}
			paidBy[refusal] += minutes;
			paidJobs.push({
				minutes,
				evidence: `${job.htmlUrl || pages.run.htmlUrl}: ${job.name} used ${plural(minutes, "paid minute")}`,
			});
		}
	}
	const paid = totalled(paidBy);
	const free = totalled(freeBy);
	const split = minutesText(paid);
	const summary = [
		`${plural(paid.total, "paid minute")} (limit ${limit})${split ? `: ${split}` : ""}`,
		...(free.total > 0
			? [
					`hosted capacity used without charge: ${plural(free.total, "minute")} (${minutesText(free)})`,
				]
			: []),
		...(visibility === "unread"
			? [
					"the repository's visibility could not be read, so standard runners count as paid",
				]
			: []),
	].join("; ");
	return {
		result: {
			state: paid.total > limit ? "breach" : "clear",
			summary,
			evidence: cap(
				paidJobs
					.sort((a, b) => b.minutes - a.minutes)
					.map((job) => job.evidence),
			),
		},
		paid,
		free,
	};
}

export function signalH11(relay: RelayFreshness): SignalResult {
	if (relay.kind === "unknown")
		return { state: "unknown", summary: relay.why, evidence: [] };
	const served = relay.served.slice(0, 12);
	if (relay.relayFiles.length === 0)
		return {
			state: "clear",
			summary: `the relay serves ${served}; ${plural(relay.behindBy, "later commit")} on ${relay.branch} changed none of its sources`,
			evidence: [],
		};
	return {
		state: "breach",
		summary: `the relay serves ${served}, behind ${relay.branch}: ${plural(relay.relayFiles.length, "relay source")} changed since; deploy it through HoBo with the owner's store session (hobo ci deploy)`,
		evidence: cap(relay.relayFiles),
	};
}

export type EvaluateInput = Readonly<{
	repository: string;
	data: WindowData;
	windowStart: string;
	windowEnd: string;
	nowMs: number;
	thresholds: Thresholds;
	previous: PreviousReport | undefined;
	truncated: boolean;
	requests: number;
	dryRun: boolean;
}>;

export function evaluate(input: EvaluateInput): HealthReport {
	const evidence = input.data.runs.map(routeEvidence);
	const h8 = signalH8(
		input.data.runs,
		input.thresholds.paidMinutesPerWindow,
		input.data.visibility,
	);
	const signals: Signals = {
		H1: signalH1(evidence),
		H6: signalH6(input.data.runs, input.nowMs, input.thresholds.stallMinutes),
		H8:
			input.truncated && h8.result.state === "clear"
				? {
						...h8.result,
						state: "unknown",
						summary: `${h8.result.summary}; this window includes unsampled runs or jobs`,
					}
				: h8.result,
		H11: signalH11(input.data.relay),
	};
	const breach = SIGNALS.some((signal) => signals[signal].state === "breach");
	return {
		v: 1,
		repository: input.repository,
		windowStart: input.windowStart,
		windowEnd: input.windowEnd,
		generatedAt: new Date(input.nowMs).toISOString(),
		dryRun: input.dryRun,
		outcome: breach ? "breach" : "clear",
		failure: "",
		truncated: input.truncated,
		runs: input.data.runs.length,
		requests: input.requests,
		signals,
		paidMinutes: h8.paid,
		freeHostedMinutes: h8.free,
	};
}

export function renderReport(report: HealthReport): string {
	const lines = [
		`## CI health: ${report.outcome}${report.dryRun ? " (dry run)" : ""}`,
		"",
		`Window ${report.windowStart} to ${report.windowEnd}: ${plural(report.runs, "run")}${report.truncated ? ", incomplete" : ""}, ${plural(report.requests, "request")}.`,
	];
	if (report.failure) lines.push("", `Failed: ${report.failure}`);
	lines.push("", "| Signal | State | Summary |", "| --- | --- | --- |");
	for (const signal of SIGNALS) {
		const result = report.signals[signal];
		lines.push(
			`| ${signal} ${SIGNAL_NAMES[signal]} | ${result.state} | ${result.summary.replaceAll("|", "\\|")} |`,
		);
	}
	for (const signal of SIGNALS) {
		const result = report.signals[signal];
		if (result.evidence.length === 0) continue;
		lines.push(
			"",
			`### ${signal}`,
			"",
			...result.evidence.map((line) => `- ${line}`),
		);
	}
	return `${lines.join("\n")}\n`;
}

export function issuePrefix(signal: Signal): string {
	return `[ci-health] ${signal}:`;
}

export function issueTitle(signal: Signal, result: SignalResult): string {
	return `${issuePrefix(signal)} ${result.summary}`.slice(0, 250);
}

export function issueBody(
	signal: Signal,
	report: HealthReport,
	runUrl: string,
): string {
	const result = report.signals[signal];
	return [
		`**${signal} ${SIGNAL_NAMES[signal]}**: ${result.summary}`,
		"",
		`Window ${report.windowStart} to ${report.windowEnd} (${plural(report.runs, "run")}).${runUrl ? ` Monitor run: ${runUrl}` : ""}`,
		...(result.evidence.length > 0
			? ["", ...result.evidence.map((line) => `- ${line}`)]
			: []),
		"",
		"See docs/ci/health-monitor.md for what this signal means and what to do.",
	].join("\n");
}

export function parseRelayOrigin(
	ciConfig: string,
	hoboConfig: string,
): string | undefined {
	const project = asObject(parseJson(ciConfig));
	const environment = asObject(
		asObject(project?.environments)?.[
			asText(project?.defaultEnvironment) ?? ""
		],
	);
	const relay = asObject(asObject(parseJson(hoboConfig))?.relay);
	let url: URL;
	try {
		url = new URL(
			asText(environment?.relayOrigin) ??
				asText(relay?.ci) ??
				asText(relay?.origin) ??
				"",
		);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" || url.username || url.password)
		return undefined;
	return url.origin;
}

export function readJsonFromZip(zip: Buffer): JsonValue | undefined {
	const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	if (eocd < 0) return undefined;
	const entries = zip.readUInt16LE(eocd + 10);
	let at = zip.readUInt32LE(eocd + 16);
	for (let index = 0; index < entries; index += 1) {
		if (zip.readUInt32LE(at) !== 0x02014b50) return undefined;
		const method = zip.readUInt16LE(at + 10);
		const compressed = zip.readUInt32LE(at + 20);
		const nameLength = zip.readUInt16LE(at + 28);
		const local = zip.readUInt32LE(at + 42);
		const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
		at +=
			46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
		if (!name.endsWith(".json")) continue;
		const start =
			local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
		const bytes = zip.subarray(start, start + compressed);
		if (method === 0) return parseJson(bytes.toString("utf8"));
		if (method === 8) return parseJson(inflateRawSync(bytes).toString("utf8"));
		return undefined;
	}
	return undefined;
}

export function parsePreviousReport(
	document: JsonValue | undefined,
	nowMs: number,
): PreviousReport | undefined {
	const report = asObject(document);
	const end = ms(asText(report?.windowEnd) ?? "");
	if (end === undefined || end > nowMs) return undefined;
	return { windowEnd: new Date(end).toISOString() };
}

export class BudgetSpent extends Error {}

export type GithubRequest = Readonly<{
	method: "GET" | "POST" | "PATCH";
	body: string;
}>;

export type Http = Readonly<{
	github(path: string, request?: GithubRequest): Promise<JsonValue | undefined>;
	raw(url: string, headers: HeadersInit): Promise<Response>;
	requests(): number;
	allowance(): GithubAllowance | undefined;
	token: string;
}>;

export type HttpOptions = Readonly<{
	token: string;
	apiUrl: string;
	fetch: typeof fetch;
	reader: ReaderName;
}>;

export function createHttp(options: HttpOptions): Http {
	const budget: number = READERS[options.reader].requestsPerRun;
	let count = 0;
	let retries = 0;
	let allowance: GithubAllowance | undefined;
	const send = (url: string, init: RequestInit): Promise<Response> => {
		if (count >= budget)
			throw new BudgetSpent(`request budget of ${budget} spent`);
		count += 1;
		return options.fetch(url, {
			...init,
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	};
	return {
		token: options.token,
		requests: () => count,
		allowance: () => allowance,
		raw: (url, headers) => send(url, { method: "GET", headers }),
		async github(path, request) {
			const headers = new Headers({
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
				"User-Agent": "hobo-ci-health",
			});
			if (options.token)
				headers.set("Authorization", `Bearer ${options.token}`);
			const init: RequestInit = { method: "GET", headers };
			if (request) {
				headers.set("Content-Type", "application/json");
				init.method = request.method;
				init.body = request.body;
			}
			const url = `${options.apiUrl}${path}`;
			let response = await send(url, init);
			if (
				init.method === "GET" &&
				GITHUB_TRANSIENT_STATUSES.has(response.status) &&
				retries < GITHUB_READ_RETRY_LIMIT &&
				count < budget
			) {
				retries += 1;
				await response.body?.cancel().catch(() => {});
				await delay(GITHUB_READ_RETRY_DELAY_MS);
				response = await send(url, init);
			}
			allowance = githubAllowance(response.headers) ?? allowance;
			const text = await response.text().catch(() => "");
			const throttle = githubThrottle(response.status, response.headers, text);
			if (throttle) throw new GithubThrottled(path, response.status, throttle);
			if (!response.ok)
				throw new Error(`GitHub answered ${response.status} at ${path}`);
			return parseJson(text);
		},
	};
}

export function givingWay(http: Http, now: () => number = Date.now): Http {
	return {
		...http,
		async github(path, request) {
			const allowance = http.allowance();
			if (allowance) assertMayRead(allowance, now());
			return http.github(path, request);
		},
	};
}

const stopsTheRun = (error: Error) =>
	error instanceof BudgetSpent || error instanceof AllowanceKept;

export function logAllowance(
	http: Http,
	reader: string,
	log: (line: string) => void,
): void {
	const allowance = http.allowance();
	if (allowance) log(allowanceNotice(reader, allowance));
}

export async function readPreviousReport(
	http: Http,
	repository: string,
	nowMs: number,
	log: (line: string) => void,
): Promise<PreviousReport | undefined> {
	const page = await http.github(
		`/repos/${repository}/actions/artifacts?name=${ARTIFACT_NAME}&per_page=1`,
	);
	const artifact = asList(asObject(page)?.artifacts)
		.map(asObject)
		.find((entry) => entry !== undefined && entry.expired !== true);
	const url = asText(artifact?.archive_download_url);
	if (!url) return undefined;
	const headers = new Headers({
		Accept: "application/vnd.github+json",
		"User-Agent": "hobo-ci-health",
	});
	if (http.token) headers.set("Authorization", `Bearer ${http.token}`);
	try {
		const response = await http.raw(url, headers);
		if (!response.ok) throw new Error(`archive answered ${response.status}`);
		const previous = parsePreviousReport(
			readJsonFromZip(Buffer.from(await response.arrayBuffer())),
			nowMs,
		);
		if (!previous) log("previous report unreadable; using the last two hours");
		return previous;
	} catch (error) {
		if (error instanceof Error && stopsTheRun(error)) throw error;
		log(
			`previous report unreadable (${error instanceof Error ? error.message : String(error)}); using the last two hours`,
		);
		return undefined;
	}
}

async function readPages<Item extends Readonly<{ id: number }>>(
	http: Http,
	path: string,
	collection: "workflow_runs" | "jobs",
	parse: (document: JsonValue | undefined) => Item[],
	maxPages: number,
): Promise<Readonly<{ items: Item[]; truncated: boolean }>> {
	const items = new Map<number, Item>();
	let expected = 0;
	for (
		let page = 1;
		page <= maxPages && http.requests() < WINDOW_REQUEST_BUDGET;
		page++
	) {
		const document = await http.github(`${path}&page=${page}`);
		const record = asObject(document);
		const rows = record?.[collection];
		if (!Array.isArray(rows))
			throw new Error(`GitHub response has no ${collection} at ${path}`);
		const entries = parse(document);
		if (entries.length !== rows.length)
			throw new Error(
				`GitHub response has incomplete ${collection} at ${path}`,
			);
		const total = asNumber(record?.total_count);
		expected = Math.max(expected, total ?? 0);
		for (const entry of entries) items.set(entry.id, entry);
		if (
			entries.length < PAGE_SIZE ||
			(total !== undefined && items.size >= expected)
		)
			return { items: [...items.values()], truncated: items.size < expected };
	}
	return { items: [...items.values()], truncated: true };
}

async function readRunJobs(http: Http, repository: string, run: WorkflowRun) {
	if (run.ranNothingWatched)
		return {
			pages: { run, jobs: [], annotations: new Map() },
			truncated: false,
		};
	const jobs = await readPages(
		http,
		`/repos/${repository}/actions/runs/${run.id}/jobs?per_page=${PAGE_SIZE}&filter=latest`,
		"jobs",
		parseJobs,
		MAX_JOB_PAGES,
	);
	const annotations = new Map<number, readonly Annotation[]>();
	const jobsWithAnnotations = new Set([
		...routeCheckRuns(jobs.items),
		...jobs.items.filter(failedLocalRunnerJob),
	]);
	for (const job of jobsWithAnnotations) {
		if (http.requests() >= WINDOW_REQUEST_BUDGET)
			return { pages: { run, jobs: jobs.items, annotations }, truncated: true };
		annotations.set(
			job.id,
			parseAnnotations(
				await http.github(
					`/repos/${repository}/check-runs/${job.id}/annotations?per_page=50`,
				),
			),
		);
	}
	return {
		pages: { run, jobs: jobs.items, annotations },
		truncated: jobs.truncated,
	};
}

export async function readWindow(
	http: Http,
	repository: string,
	windowStart: string,
	windowEnd: string,
): Promise<Readonly<{ runs: RunPages[]; truncated: boolean }>> {
	const listed = await readPages(
		http,
		`/repos/${repository}/actions/runs?per_page=${PAGE_SIZE}&created=${encodeURIComponent(`${windowStart}..${windowEnd}`)}`,
		"workflow_runs",
		parseRuns,
		MAX_RUN_PAGES,
	);
	const runs: RunPages[] = [];
	let truncated = listed.truncated;
	for (let offset = 0; offset < listed.items.length; ) {
		const width = Math.min(
			JOB_READ_CONCURRENCY,
			WINDOW_REQUEST_BUDGET - http.requests(),
		);
		if (width <= 0) return { runs, truncated: true };
		const batch = await Promise.allSettled(
			listed.items
				.slice(offset, offset + width)
				.map((run) => readRunJobs(http, repository, run)),
		);
		for (const result of batch) {
			if (result.status === "rejected") throw result.reason;
			const row = result.value;
			runs.push(row.pages);
			truncated ||= row.truncated;
		}
		offset += width;
	}
	return { runs, truncated };
}

const COMMIT = /^[0-9a-f]{40}$/u;
const COMPARE_FILE_LIMIT = 300;

export function parseRelayInputs(text: string): readonly string[] {
	return asList(parseJson(text)).flatMap((entry) => {
		const dir = asText(entry);
		return dir ? [dir] : [];
	});
}

export function touchesRelayInput(
	file: string,
	inputDirs: readonly string[],
): boolean {
	return inputDirs.some((dir) => file === dir || file.startsWith(`${dir}/`));
}

export async function readRelayFreshness(
	http: Http,
	repository: string,
	origin: string | undefined,
	inputDirs: readonly string[],
): Promise<RelayFreshness> {
	if (!origin)
		return { kind: "unknown", why: "no relay named in .hobo/ci.json" };
	if (inputDirs.length === 0)
		return {
			kind: "unknown",
			why: "the relay's source directories are unknown",
		};
	try {
		const health = await http.raw(`${origin}/healthz`, {
			Accept: "application/json",
		});
		if (!health.ok)
			return { kind: "unknown", why: `/healthz answered ${health.status}` };
		const served = asText(asObject(parseJson(await health.text()))?.commit);
		if (!served || !COMMIT.test(served))
			return { kind: "unknown", why: "/healthz names no commit" };
		const branch = asText(
			asObject(await http.github(`/repos/${repository}`))?.default_branch,
		);
		if (!branch)
			return { kind: "unknown", why: "the default branch is unknown" };
		const compare = asObject(
			await http.github(
				`/repos/${repository}/compare/${served}...${encodeURIComponent(branch)}`,
			),
		);
		const behindBy = asNumber(compare?.ahead_by);
		if (behindBy === undefined)
			return { kind: "unknown", why: "the comparison answered something else" };
		const files = asList(compare?.files).flatMap((entry) => {
			const name = asText(asObject(entry)?.filename);
			return name ? [name] : [];
		});
		const relayFiles = files.filter((file) =>
			touchesRelayInput(file, inputDirs),
		);
		if (relayFiles.length === 0 && files.length >= COMPARE_FILE_LIMIT)
			return {
				kind: "unknown",
				why: `${served.slice(0, 12)} is ${plural(behindBy, "commit")} behind ${branch}, more files than one comparison lists`,
			};
		return { kind: "known", served, branch, behindBy, relayFiles };
	} catch (error) {
		if (error instanceof Error && stopsTheRun(error)) throw error;
		return {
			kind: "unknown",
			why: `relay freshness unread (${error instanceof Error ? error.message : String(error)})`,
		};
	}
}

export type IssueOptions = Readonly<{ assignee: string; runUrl: string }>;

export async function raiseIssues(
	http: Http,
	repository: string,
	report: HealthReport,
	options: IssueOptions,
): Promise<string[]> {
	const breached = SIGNALS.filter(
		(signal) => report.signals[signal].state === "breach",
	);
	if (breached.length === 0) return [];
	const open = asList(
		await http.github(
			`/repos/${repository}/issues?labels=${ISSUE_LABEL}&state=open&per_page=100`,
		),
	).flatMap((entry) => {
		const issue = asObject(entry);
		const number = asNumber(issue?.number);
		if (number === undefined || issue?.pull_request !== undefined) return [];
		return [{ number, title: asText(issue?.title) ?? "" }];
	});
	const done: string[] = [];
	for (const signal of breached) {
		const body = issueBody(signal, report, options.runUrl);
		const existing = open.find((issue) =>
			issue.title.startsWith(issuePrefix(signal)),
		);
		if (existing) {
			await http.github(
				`/repos/${repository}/issues/${existing.number}/comments`,
				{ method: "POST", body: JSON.stringify({ body }) },
			);
			done.push(`${signal}: commented on #${existing.number}`);
			continue;
		}
		const issue = {
			title: issueTitle(signal, report.signals[signal]),
			body,
			labels: [ISSUE_LABEL],
		};
		let created: JsonValue | undefined;
		try {
			created = await http.github(`/repos/${repository}/issues`, {
				method: "POST",
				body: JSON.stringify(
					options.assignee
						? { ...issue, assignees: [options.assignee] }
						: issue,
				),
			});
		} catch (error) {
			if (
				!options.assignee ||
				!(error instanceof Error ? error.message : String(error)).includes(
					" 422 ",
				)
			)
				throw error;
			created = await http.github(`/repos/${repository}/issues`, {
				method: "POST",
				body: JSON.stringify(issue),
			});
		}
		done.push(
			`${signal}: opened #${asNumber(asObject(created)?.number) ?? "?"}`,
		);
	}
	return done;
}

function positive(
	env: NodeJS.ProcessEnv,
	name: string,
	fallback: number,
): number {
	return inputOrDefault(
		name,
		readEnvironment(env, name, checkPositiveInteger, "number"),
		fallback,
	);
}

export type GithubApiAccess = Readonly<{
	token: string | undefined;
	apiUrl: string;
}>;

export function githubApiAccess(env: NodeJS.ProcessEnv): GithubApiAccess {
	return {
		token: inputOrDefault(
			"GITHUB_TOKEN",
			readEnvironment(env, "GITHUB_TOKEN", checkInputText),
			undefined,
		),
		apiUrl: inputOrDefault(
			"GITHUB_API_URL",
			readEnvironment(env, "GITHUB_API_URL", checkInputText),
			"https://api.github.com",
		),
	};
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

function readText(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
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
	relayConfig: string;
	hoboConfig: string;
	relayInputs: string;
}>;

const defaultIo = (): MainIo => ({
	fetch,
	now: Date.now,
	log: (line) => console.log(line),
	relayConfig: readText(".hobo/ci.json"),
	hoboConfig: readText(".hobo/hobo.json"),
	relayInputs: readText(RELAY_INPUTS_FILE),
});

export async function readVisibility(
	http: Http,
	repository: string,
): Promise<Visibility> {
	try {
		const answer = asObject(await http.github(`/repos/${repository}`));
		if (answer?.visibility === "public" && answer.private === false)
			return "public";
		return answer?.private === true ? "private" : "unread";
	} catch (error) {
		if (error instanceof GithubThrottled) throw error;
		return "unread";
	}
}

export async function main(
	argv: readonly string[] = process.argv.slice(2),
	env: NodeJS.ProcessEnv = process.env,
	io: MainIo = defaultIo(),
): Promise<number> {
	const nowMs = io.now();
	const dryRun = argv.includes("--dry-run") || env.CI_HEALTH_DRY_RUN === "true";
	const repository = repositoryFrom(env);
	const access = githubApiAccess(env);
	const http = createHttp({
		token: access.token ?? "",
		apiUrl: access.apiUrl,
		fetch: io.fetch,
		reader: "ci-health",
	});
	const reading = givingWay(http, io.now);
	const thresholds: Thresholds = {
		stallMinutes: positive(
			env,
			"CI_HEALTH_STALL_MINUTES",
			DEFAULT_STALL_MINUTES,
		),
		paidMinutesPerWindow: positive(
			env,
			"CI_HEALTH_PAID_MINUTES_PER_WINDOW",
			DEFAULT_PAID_MINUTES_PER_WINDOW,
		),
	};
	const windowEnd = new Date(nowMs).toISOString();
	let windowStart = new Date(nowMs - DEFAULT_WINDOW_MS).toISOString();
	let previous: PreviousReport | undefined;
	let report: HealthReport;
	try {
		previous = await readPreviousReport(reading, repository, nowMs, io.log);
		if (previous) windowStart = previous.windowEnd;
		const window = await readWindow(
			reading,
			repository,
			windowStart,
			windowEnd,
		);
		const visibility = await readVisibility(reading, repository);
		const relay = await readRelayFreshness(
			reading,
			repository,
			parseRelayOrigin(io.relayConfig, io.hoboConfig),
			parseRelayInputs(io.relayInputs),
		);
		report = evaluate({
			repository,
			data: { runs: window.runs, relay, visibility },
			windowStart,
			windowEnd,
			nowMs,
			thresholds,
			previous,
			truncated: window.truncated,
			requests: http.requests(),
			dryRun,
		});
	} catch (error) {
		report = {
			v: 1,
			repository,
			windowStart,
			windowEnd: windowStart,
			generatedAt: windowEnd,
			dryRun,
			outcome: "failed",
			failure:
				error instanceof GithubThrottled
					? `rate limited: ${error.message}`
					: error instanceof Error
						? error.message
						: String(error),
			truncated: false,
			runs: 0,
			requests: http.requests(),
			signals: {
				H1: NOT_COMPUTED,
				H6: NOT_COMPUTED,
				H8: NOT_COMPUTED,
				H11: NOT_COMPUTED,
			},
			paidMinutes: totalled(noMinutes()),
			freeHostedMinutes: totalled(noMinutes()),
		};
	}
	const markdown = renderReport(report);
	io.log(markdown);
	logAllowance(http, "ci-health", io.log);
	writeFileSync(
		env.CI_HEALTH_REPORT_PATH || REPORT_FILE,
		`${JSON.stringify(report, null, 2)}\n`,
	);
	if (env.GITHUB_STEP_SUMMARY)
		appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
	if (report.outcome === "failed") return 2;
	if (dryRun) {
		io.log("dry run: no issue written");
		return 0;
	}
	if (report.outcome === "clear") return 0;
	const runUrl =
		env.GITHUB_RUN_ID && env.GITHUB_SERVER_URL
			? `${env.GITHUB_SERVER_URL}/${repository}/actions/runs/${env.GITHUB_RUN_ID}`
			: "";
	try {
		for (const line of await raiseIssues(http, repository, report, {
			assignee: env.CI_HEALTH_ASSIGNEE ?? "",
			runUrl,
		}))
			io.log(line);
	} catch (error) {
		io.log(
			`could not raise issues: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 2;
	}
	return 1;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href)
	process.exitCode = await main();
