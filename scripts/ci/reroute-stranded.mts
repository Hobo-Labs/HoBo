#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	actionsClient,
	type GithubAllowance,
	GithubThrottled,
	MAX_REROUTE_ATTEMPT,
	MAX_REROUTES_PER_SWEEP,
	type RerouteReport,
	sweepStrandedRuns,
	sweptLabels,
} from "#hobo/ci-core/stranded-sweep";
import {
	asList,
	earlierSweep,
	type FailedRun,
	HELD_RUNS_TITLE,
	recoverCapturedRuns,
	sweepScope,
} from "./capture-recovery.mts";
import {
	allowanceNotice,
	READERS,
	THROTTLED_TITLE,
} from "./github-allowance.mts";
import {
	LEDGER_WORKFLOW,
	parseLedgerRuns,
	refreshDecision,
} from "./ledger-refresh.mts";
import {
	asNumber,
	asObject,
	asText,
	type JsonValue,
	RUNNER_ROUTING_PATH,
} from "./runner-routing.mts";

export const PROBE_REFRESH_SECONDS = 5 * 60;
export const SWEEP_WINDOW_SECONDS =
	3600 / READERS["stranded-sweep"].runsPerHour;
export const SWEEP_GATE_RUNS = 30;
export const SKIPPED_REQUEST_RUN_TITLE = "Fabric request without reroute sweep";

export function probeIsStale(
	probeRunsPage: JsonValue | undefined,
	nowMs: number,
): boolean {
	const newest = asList(asObject(probeRunsPage)?.workflow_runs).reduce<number>(
		(latest, entry) =>
			Math.max(latest, Date.parse(asText(asObject(entry)?.created_at) ?? "")),
		Number.NEGATIVE_INFINITY,
	);
	return !(nowMs - newest < PROBE_REFRESH_SECONDS * 1000);
}

export function sweepsThisWindow(
	page: JsonValue | undefined,
	ownRunId: number,
	windowSeconds = SWEEP_WINDOW_SECONDS,
): boolean {
	const runs = asList(asObject(page)?.workflow_runs).flatMap((entry) => {
		const run = asObject(entry);
		const id = asNumber(run?.id);
		const createdAtMs = Date.parse(asText(run?.created_at) ?? "");
		return id === undefined ||
			!Number.isFinite(createdAtMs) ||
			run?.display_title === SKIPPED_REQUEST_RUN_TITLE
			? []
			: [{ id, createdAtMs, conclusion: asText(run?.conclusion) }];
	});
	const own = runs.find((run) => run.id === ownRunId);
	if (!own) return true;
	const windowOf = (ms: number) => Math.floor(ms / (windowSeconds * 1000));
	return !runs.some(
		(run) =>
			run.id < ownRunId &&
			windowOf(run.createdAtMs) === windowOf(own.createdAtMs) &&
			run.conclusion === "success",
	);
}

type Fetch = typeof fetch;

export type RerouteIo = Readonly<{
	fetch: Fetch;
	now: () => number;
	sleep: (seconds: number) => Promise<void>;
	log: (line: string) => void;
	config: string | undefined;
}>;

const escapeCommand = (message: string) =>
	message.replace(/%/gu, "%25").replace(/\r/gu, "%0D").replace(/\n/gu, "%0A");

export async function main(
	env: NodeJS.ProcessEnv = process.env,
	io: RerouteIo = {
		fetch,
		now: Date.now,
		sleep: (seconds) => delay(seconds * 1000),
		log: (line) => console.log(line),
		config: (() => {
			try {
				return readFileSync(RUNNER_ROUTING_PATH, "utf8");
			} catch {
				return undefined;
			}
		})(),
	},
): Promise<number> {
	let seen: GithubAllowance | undefined;
	try {
		return await sweep(env, io, (allowance) => {
			seen = allowance;
		});
	} catch (error) {
		if (!(error instanceof GithubThrottled)) throw error;
		io.log(
			`::error title=${THROTTLED_TITLE}::${escapeCommand(`reroute-stranded: ${error.message}; the sweep stopped, and the next pass covers its window too`)}`,
		);
		return 1;
	} finally {
		if (seen) io.log(allowanceNotice("reroute-stranded", seen));
	}
}

async function sweep(
	env: NodeJS.ProcessEnv,
	io: RerouteIo,
	onAllowance: (allowance: GithubAllowance) => void,
): Promise<number> {
	const token = env.GITHUB_TOKEN ?? "";
	const repository = env.GITHUB_REPOSITORY ?? "";
	const api = env.GITHUB_API_URL ?? "https://api.github.com";
	if (!token || !/^[\w.-]+\/[\w.-]+$/u.test(repository)) {
		io.log("reroute-stranded: GITHUB_TOKEN and GITHUB_REPOSITORY are required");
		return 2;
	}
	const dryRun = env.REROUTE_STRANDED_DRY_RUN !== "false";
	const client = actionsClient({
		fetch: io.fetch,
		sleep: io.sleep,
		apiUrl: api,
		repository,
		token,
		onAllowance,
	});
	const { get, post } = client;
	const ownRunId = Number(env.GITHUB_RUN_ID ?? "");
	const gateWorkflow = env.REROUTE_STRANDED_GATE_WORKFLOW ?? "";
	if (
		env.GITHUB_EVENT_NAME === "workflow_run" &&
		/^[\w.-]+\.ya?ml$/u.test(gateWorkflow) &&
		Number.isSafeInteger(ownRunId) &&
		ownRunId > 0
	) {
		const own = await get(
			`/actions/workflows/${gateWorkflow}/runs?event=workflow_run&per_page=${SWEEP_GATE_RUNS}`,
		).catch(() => null);
		if (!sweepsThisWindow(own, ownRunId)) {
			io.log(
				`reroute-stranded: an earlier successful run covered this ${SWEEP_WINDOW_SECONDS / 60}-minute window`,
			);
			return 0;
		}
	}
	const record = (
		run: RerouteReport["run"],
		runner: string,
		waitedSeconds: number,
		why: RerouteReport["why"] | "captured",
		action: string,
	) =>
		io.log(
			`::warning title=hobo-ci-reroute::${escapeCommand(
				JSON.stringify({
					v: 1,
					runId: run.id,
					workflow: run.path.split("/").at(-1),
					attempt: run.attempt,
					runner,
					waitedSeconds,
					why,
					action,
				}),
			)}`,
		);
	const looksBackInFull = env.GITHUB_EVENT_NAME === "workflow_dispatch";
	const earlierSweeps =
		!looksBackInFull && /^[\w.-]+\.ya?ml$/u.test(gateWorkflow)
			? await get(
					`/actions/workflows/${gateWorkflow}/runs?event=workflow_run&status=success&per_page=${SWEEP_GATE_RUNS}`,
				).catch(() => undefined)
			: undefined;
	const scope = await sweepScope(
		get,
		io.now(),
		earlierSweep(
			earlierSweeps,
			SWEEP_WINDOW_SECONDS,
			SKIPPED_REQUEST_RUN_TITLE,
		),
	);
	const held: number[] = [];
	const cancelled: number[] = [];
	const carryHeldRuns = () =>
		io.log(`::notice title=${HELD_RUNS_TITLE}::${JSON.stringify(held)}`);
	let failed = await recoverCapturedRuns(
		{
			get,
			post,
			report: (run: FailedRun, runner, action, waitedSeconds) =>
				record(run, runner, waitedSeconds, "captured", action),
			log: io.log,
			nowMs: io.now(),
			dryRun,
			maxAttempt: MAX_REROUTE_ATTEMPT,
			maxReruns: MAX_REROUTES_PER_SWEEP,
		},
		scope,
		held,
		cancelled,
	);
	const labels = sweptLabels(io.config);
	if (labels.size === 0) {
		held.push(...cancelled);
		carryHeldRuns();
		io.log("reroute-stranded: no self-hosted or external label is routed");
		return failed > 0 ? 1 : 0;
	}
	const defaultBranch = env.REROUTE_STRANDED_PROBE_REF ?? "";
	const ledgerWorkflow = `/actions/workflows/${LEDGER_WORKFLOW}`;
	const ledgerRunsPage = await get(`${ledgerWorkflow}/runs?per_page=20`).catch(
		() => undefined,
	);
	if (ledgerRunsPage !== undefined && defaultBranch !== "") {
		const ledger = refreshDecision(parseLedgerRuns(ledgerRunsPage), io.now());
		if (ledger.dispatch && dryRun)
			io.log(`reroute-stranded: ${ledger.reason} (dry run)`);
		else if (ledger.dispatch) {
			const dispatched = await post(`${ledgerWorkflow}/dispatches`, {
				ref: defaultBranch,
			});
			io.log(
				`reroute-stranded: ${ledger.reason}; dispatching the provider ledger answered ${dispatched.status}`,
			);
		}
	}
	const swept = await sweepStrandedRuns({
		client,
		labels,
		interruptedSinceMs: scope.sinceMs,
		carried: cancelled,
		cancelledBy: new Set(["github-actions[bot]"]),
		dryRun,
		now: io.now,
		sleep: io.sleep,
		report: ({ run, label, waitedSeconds, why, action }) =>
			record(run, label, waitedSeconds, why, action),
		log: io.log,
	});
	held.push(...swept.held);
	failed += swept.failed;
	carryHeldRuns();
	return failed > 0 ? 1 : 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	process.exitCode = await main();
}
