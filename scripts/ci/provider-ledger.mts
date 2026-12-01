import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
	externalCandidates,
	type JsonValue,
	PROVIDER_LEDGER_KIND,
	PROVIDER_LEDGER_REF,
	parseProviderLedger,
	type QueueReader,
	utcMonth,
	wholeNumber,
} from "./route-runner.mts";
import { writeRoutingSlip } from "./routing-slip-probe.mts";
import {
	asObject,
	asText,
	parseJson,
	RUNNER_ROUTING_PATH,
	readRoutingSlip,
} from "./runner-routing.mts";

export const MAX_RUNS_PER_SCAN = 400;
export const MAX_JOB_PAGES_PER_RUN = 5;

export type LedgerState = Readonly<{
	month: string;
	cursorRunId: number;
	settled: Readonly<Record<string, number>>;
	lastPickupAtMs: Readonly<Record<string, number>>;
}>;

export type LedgerScan = Readonly<{
	state: LedgerState;
	complete: boolean;
	minutes: Readonly<Record<string, number>>;
}>;

type ListedRun = Readonly<{ id: number; completed: boolean }>;

const list = (value: JsonValue | undefined): readonly JsonValue[] =>
	Array.isArray(value) ? value : [];

const whole = (value: JsonValue | undefined) => wholeNumber(value, 0);

function counts(value: JsonValue | undefined) {
	return Object.fromEntries(
		Object.entries(asObject(value) ?? {}).flatMap(([key, entry]) => {
			const n = whole(entry);
			return n === undefined ? [] : [[key, n] as const];
		}),
	);
}

export function ledgerState(
	text: string | undefined,
	nowMs: number,
): LedgerState {
	const month = utcMonth(nowMs);
	const body = asObject(parseJson(text ?? ""));
	const cursor = asObject(body?.cursor);
	if (
		!parseProviderLedger(text ?? "") ||
		asText(body?.month) !== month ||
		whole(cursor?.runId) === undefined
	)
		return { month, cursorRunId: 0, settled: {}, lastPickupAtMs: {} };
	return {
		month,
		cursorRunId: whole(cursor?.runId) ?? 0,
		settled: counts(cursor?.settled),
		lastPickupAtMs: counts(cursor?.lastPickupAtMs),
	};
}

export function jobMinutes(
	job: JsonValue,
	label: string,
	nowMs: number,
): number | undefined {
	const body = asObject(job);
	const labels = list(body?.labels).flatMap((entry) => asText(entry) ?? []);
	if (labels.length !== 1 || labels[0]?.toLowerCase() !== label)
		return undefined;
	const startedAtMs = Date.parse(asText(body?.started_at) ?? "");
	if (!asText(body?.runner_name) || Number.isNaN(startedAtMs)) return undefined;
	const completedAtMs = Date.parse(asText(body?.completed_at) ?? "");
	const endMs = Number.isNaN(completedAtMs) ? nowMs : completedAtMs;
	return Math.max(1, Math.ceil(Math.max(0, endMs - startedAtMs) / 60_000));
}

async function runsAbove(
	read: QueueReader,
	repository: string,
	month: string,
	cursorRunId: number,
): Promise<ListedRun[]> {
	const runs: ListedRun[] = [];
	for (let page = 1; ; page++) {
		const body = asObject(
			await read(
				`/repos/${repository}/actions/runs?created=%3E%3D${month}-01&per_page=100&page=${page}`,
			),
		);
		const entries = list(body?.workflow_runs).flatMap((entry) => {
			const run = asObject(entry);
			const id = whole(run?.id);
			return id === undefined
				? []
				: [{ id, completed: asText(run?.status) === "completed" }];
		});
		runs.push(...entries.filter((run) => run.id > cursorRunId));
		if (entries.length < 100 || entries.some((run) => run.id <= cursorRunId))
			break;
	}
	return runs.sort((left, right) => left.id - right.id);
}

export async function scanProviderLedger(input: {
	read: QueueReader;
	repository: string;
	labels: readonly string[];
	previous: string | undefined;
	nowMs: number;
	maxRuns?: number;
}): Promise<LedgerScan> {
	const start = ledgerState(input.previous, input.nowMs);
	const settled = { ...start.settled };
	const lastPickupAtMs = { ...start.lastPickupAtMs };
	const pending: Record<string, number> = {};
	const runs = await runsAbove(
		input.read,
		input.repository,
		start.month,
		start.cursorRunId,
	);
	const budget = input.maxRuns ?? MAX_RUNS_PER_SCAN;
	let cursorRunId = start.cursorRunId;
	let contiguous = true;
	for (const run of runs.slice(0, budget)) {
		const perRun: Record<string, number> = {};
		for (let page = 1; page <= MAX_JOB_PAGES_PER_RUN; page++) {
			const jobs = list(
				asObject(
					await input.read(
						`/repos/${input.repository}/actions/runs/${run.id}/jobs?filter=all&per_page=100&page=${page}`,
					),
				)?.jobs,
			);
			for (const job of jobs)
				for (const label of input.labels) {
					const minutes = jobMinutes(job, label, input.nowMs);
					if (minutes === undefined) continue;
					perRun[label] = (perRun[label] ?? 0) + minutes;
					const startedAtMs = Date.parse(
						asText(asObject(job)?.started_at) ?? "",
					);
					lastPickupAtMs[label] = Math.max(
						lastPickupAtMs[label] ?? 0,
						startedAtMs,
					);
				}
			if (jobs.length < 100) break;
		}
		contiguous &&= run.completed;
		const into = contiguous ? settled : pending;
		for (const [label, minutes] of Object.entries(perRun))
			into[label] = (into[label] ?? 0) + minutes;
		if (contiguous) cursorRunId = run.id;
	}
	const minutes: Record<string, number> = {};
	for (const label of input.labels)
		minutes[label] = (settled[label] ?? 0) + (pending[label] ?? 0);
	return {
		state: { month: start.month, cursorRunId, settled, lastPickupAtMs },
		complete: runs.length <= budget,
		minutes,
	};
}

export function ledgerMessage(scan: LedgerScan, nowMs: number): string {
	const labels: Record<string, { minutes: number; lastPickupAtMs?: number }> =
		{};
	for (const [label, minutes] of Object.entries(scan.minutes)) {
		const pickup = scan.state.lastPickupAtMs[label];
		labels[label] =
			pickup === undefined ? { minutes } : { minutes, lastPickupAtMs: pickup };
	}
	return JSON.stringify({
		v: 1,
		kind: PROVIDER_LEDGER_KIND,
		month: scan.state.month,
		observedAtMs: scan.complete ? nowMs : 0,
		labels,
		cursor: {
			runId: scan.state.cursorRunId,
			settled: scan.state.settled,
			lastPickupAtMs: scan.state.lastPickupAtMs,
		},
	});
}

export function ledgerLabels(config: string | undefined): string[] {
	return externalCandidates(config, [])
		.filter((candidate) => candidate.includedMinutesPerMonth !== undefined)
		.map((candidate) => candidate.label);
}

async function main(): Promise<void> {
	const repository = process.env.GITHUB_REPOSITORY ?? "";
	const token = process.env.GITHUB_TOKEN ?? "";
	const apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";
	if (!repository || !token)
		throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are required");
	const config = readFileSync(RUNNER_ROUTING_PATH, "utf8");
	const labels = ledgerLabels(config);
	const headers = {
		accept: "application/vnd.github+json",
		authorization: `Bearer ${token}`,
		"x-github-api-version": "2022-11-28",
	};
	const read: QueueReader = async (path) => {
		const response = await fetch(`${apiUrl}${path}`, {
			headers,
			signal: AbortSignal.timeout(20_000),
		});
		if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
		return parseJson(await response.text()) ?? null;
	};
	const previous = await readRoutingSlip({
		apiUrl,
		repository,
		token,
		ref: PROVIDER_LEDGER_REF,
	});
	const nowMs = Date.now();
	const scan = await scanProviderLedger({
		read,
		repository,
		labels,
		previous: previous.kind === "found" ? previous.text : undefined,
		nowMs,
	});
	const message = ledgerMessage(scan, nowMs);
	await writeRoutingSlip({
		apiUrl,
		repository,
		token,
		fetch,
		ref: PROVIDER_LEDGER_REF,
		message,
	});
	console.log(message);
	if (process.env.GITHUB_OUTPUT)
		appendFileSync(
			process.env.GITHUB_OUTPUT,
			`labels=${JSON.stringify(labels)}\n`,
		);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	if (process.argv.includes("--labels")) {
		const labels = ledgerLabels(readFileSync(RUNNER_ROUTING_PATH, "utf8"));
		console.log(JSON.stringify(labels));
	} else await main();
}
