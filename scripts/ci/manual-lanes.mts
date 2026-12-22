#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
	asList,
	asNumber,
	asObject,
	asText,
	createHttp,
	githubApiAccess,
	type Http,
	parseJobs,
} from "./ci-health.mts";
import { type Lane, loadLanes } from "./ci-lanes.mts";
import { attempt, reportVerdicts, type Verdict } from "./signal-issues.mts";

const DISPATCH = "workflow_dispatch";
const VERIFICATION_WORKFLOW = ".github/workflows/verification.yml";
const SUITE_INPUT = "${{ inputs.verification }}";
const DAY_MS = 86_400_000;
export const MAX_PASS_AGE_DAYS = 30;
const RUNS_PER_PAGE = 100;
const MAX_RUN_PAGES = 5;
const GUIDE =
	"See docs/ci/health-monitor.md (manual-only lanes) for what this signal means and what to do.";

export type DispatchedLane = Readonly<{
	id: string;
	workflow: string;
	job: string;
	runTitle: string | undefined;
}>;

export type Outcome = Readonly<{
	passed: boolean;
	sha: string;
	at: string;
	url: string;
}>;

export type LaneState =
	| Readonly<{ kind: "passed" | "stale"; pass: Outcome }>
	| Readonly<{ kind: "red"; failure: Outcome; pass: Outcome | undefined }>
	| Readonly<{ kind: "never run" }>;

export function isManualOnly(lane: Pick<Lane, "events">): boolean {
	return (
		lane.events.length > 0 && lane.events.every((event) => event === DISPATCH)
	);
}

function jobNames(workflow: string): ReadonlyMap<string, string> {
	const [, jobs = ""] = workflow.split(/^jobs:$/mu);
	const blocks = jobs.split(/^ {2}([\w-]+):$/mu).slice(1);
	const names = new Map<string, string>();
	for (let index = 0; index < blocks.length; index += 2) {
		const id = blocks[index] ?? "";
		const written = /^ {4}name: (.+)$/mu.exec(blocks[index + 1] ?? "")?.[1];
		names.set(id, written?.replace(/^(["'])(.*)\1$/u, "$2") ?? id);
	}
	return names;
}

function suiteOptions(workflow: string): readonly string[] {
	const listed = /^ {8}options:\n((?: {10}- .+\n)+)/mu.exec(workflow)?.[1];
	return [...(listed ?? "").matchAll(/- (\S+)/gu)].flatMap(
		([, option]) => option ?? [],
	);
}

export function dispatchedLane(
	lane: Pick<Lane, "id" | "from">,
	readWorkflow: (path: string) => string | undefined,
): DispatchedLane {
	const verification = readWorkflow(VERIFICATION_WORKFLOW) ?? "";
	if (suiteOptions(verification).includes(lane.id)) {
		const title = /^run-name: (.+)$/mu.exec(verification)?.[1];
		const job = jobNames(verification).get("verify");
		if (!title?.includes(SUITE_INPUT) || !job?.includes(SUITE_INPUT))
			throw new Error(
				`${VERIFICATION_WORKFLOW}: the run and its verify job must name the suite`,
			);
		return {
			id: lane.id,
			workflow: VERIFICATION_WORKFLOW,
			job: job.replace(SUITE_INPUT, lane.id),
			runTitle: title.replace(SUITE_INPUT, lane.id),
		};
	}
	for (const source of [lane.from].flat()) {
		const [workflow = "", id = ""] = source.split("#");
		if (workflow === VERIFICATION_WORKFLOW) continue;
		const text = readWorkflow(workflow) ?? "";
		const job = jobNames(text).get(id);
		if (job !== undefined && /^ {2}workflow_dispatch:/mu.test(text))
			return { id: lane.id, workflow, job, runTitle: undefined };
	}
	throw new Error(
		`${lane.id} runs only on manual dispatch, but no workflow can dispatch it; add it to the suites in ${VERIFICATION_WORKFLOW}`,
	);
}

export function laneState(
	outcomes: readonly Outcome[],
	nowMs: number,
): LaneState {
	const newestFirst = [...outcomes].sort(
		(a, b) => Date.parse(b.at) - Date.parse(a.at),
	);
	const latest = newestFirst[0];
	if (!latest) return { kind: "never run" };
	const pass = newestFirst.find((outcome) => outcome.passed);
	if (!latest.passed || !pass) return { kind: "red", failure: latest, pass };
	const stale = ageInDays(pass, nowMs) > MAX_PASS_AGE_DAYS;
	return { kind: stale ? "stale" : "passed", pass };
}

function ageInDays(outcome: Outcome, nowMs: number): number {
	return (nowMs - Date.parse(outcome.at)) / DAY_MS;
}

function describeOutcome(outcome: Outcome, nowMs: number): string {
	return `on commit ${outcome.sha.slice(0, 8)}, ${ageInDays(outcome, nowMs).toFixed(1)} days ago (${outcome.url})`;
}

function describeState(state: LaneState, nowMs: number): string {
	if (state.kind === "never run") return "never run on main";
	if (state.kind !== "red")
		return `${state.kind === "stale" ? "stale, " : ""}last passed ${describeOutcome(state.pass, nowMs)}`;
	return `red ${describeOutcome(state.failure, nowMs)}; ${state.pass ? `last passed ${describeOutcome(state.pass, nowMs)}` : "never passed on main"}`;
}

function dispatchCommand({ id, workflow, runTitle }: DispatchedLane): string {
	const file = workflow.split("/").at(-1);
	return `gh workflow run ${file} --ref main${runTitle === undefined ? "" : ` -f verification=${id}`}`;
}

export function manualLanesVerdict(
	lanes: readonly Readonly<{ lane: DispatchedLane; state: LaneState }>[],
	nowMs: number,
): Verdict {
	const attention = (["red", "stale", "never run"] as const).flatMap((kind) => {
		const ids = lanes
			.filter(({ state }) => state.kind === kind)
			.map(({ lane }) => lane.id);
		return ids.length > 0 ? [`${ids.length} ${kind} (${ids.join(", ")})`] : [];
	});
	return {
		state: attention.length > 0 ? "breach" : "clear",
		summary:
			attention.length > 0
				? `manual-only lanes: ${attention.join("; ")}`
				: `all ${lanes.length} manual-only lanes passed on main in the last ${MAX_PASS_AGE_DAYS} days`,
		evidence: lanes.map(
			({ lane, state }) =>
				`\`${lane.id}\`: ${describeState(state, nowMs)}${state.kind === "passed" ? "" : `. Run it: \`${dispatchCommand(lane)}\``}`,
		),
	};
}

async function readOutcomes(
	http: Http,
	repository: string,
	workflow: string,
	lanes: readonly DispatchedLane[],
): Promise<ReadonlyMap<string, readonly Outcome[]>> {
	const outcomes = new Map<string, Outcome[]>();
	for (const { id } of lanes) outcomes.set(id, []);
	const file = workflow.split("/").at(-1);
	for (let page = 1; ; page += 1) {
		const listed = asObject(
			await http.github(
				`/repos/${repository}/actions/workflows/${file}/runs?event=${DISPATCH}&branch=main&status=completed&per_page=${RUNS_PER_PAGE}&page=${page}`,
			),
		);
		const runs = asList(listed?.workflow_runs).map(asObject);
		for (const run of runs) {
			const waiting = lanes.filter(
				(lane) =>
					!outcomes.get(lane.id)?.some((outcome) => outcome.passed) &&
					(lane.runTitle === undefined ||
						lane.runTitle === asText(run?.display_title)),
			);
			const id = asNumber(run?.id);
			if (waiting.length === 0 || id === undefined) continue;
			const jobs = parseJobs(
				await http.github(
					`/repos/${repository}/actions/runs/${id}/jobs?per_page=100`,
				),
			);
			for (const lane of waiting) {
				const job = jobs.find(
					({ name, conclusion }) =>
						name === lane.job &&
						["success", "failure", "timed_out"].includes(conclusion),
				);
				if (job)
					outcomes.get(lane.id)?.push({
						passed: job.conclusion === "success",
						sha: asText(run?.head_sha) ?? "",
						at: job.completedAt,
						url: job.htmlUrl,
					});
			}
		}
		const complete = [...outcomes.values()].every((found) =>
			found.some((outcome) => outcome.passed),
		);
		if (complete || runs.length < RUNS_PER_PAGE) return outcomes;
		if (page === MAX_RUN_PAGES)
			throw new Error(
				`${workflow}: the newest ${page * RUNS_PER_PAGE} dispatched runs do not show a pass of every lane`,
			);
	}
}

export async function readManualLanes(
	http: Http,
	repository: string,
	lanes: readonly DispatchedLane[],
	nowMs: number,
): Promise<Readonly<{ lane: DispatchedLane; state: LaneState }>[]> {
	const byWorkflow = new Map<string, readonly Outcome[]>();
	for (const workflow of new Set(lanes.map((lane) => lane.workflow)))
		for (const [id, outcomes] of await readOutcomes(
			http,
			repository,
			workflow,
			lanes.filter((lane) => lane.workflow === workflow),
		))
			byWorkflow.set(id, outcomes);
	return lanes.map((lane) => ({
		lane,
		state: laneState(byWorkflow.get(lane.id) ?? [], nowMs),
	}));
}

export function manualLanes(): DispatchedLane[] {
	return loadLanes()
		.filter(isManualOnly)
		.map((lane) =>
			dispatchedLane(lane, (path) =>
				existsSync(path) ? readFileSync(path, "utf8") : undefined,
			),
		);
}

export async function main(env: NodeJS.ProcessEnv = process.env) {
	const repository = env.GITHUB_REPOSITORY;
	if (!repository) throw new Error("set GITHUB_REPOSITORY");
	const access = githubApiAccess(env);
	const http = createHttp({
		token: access.token ?? "",
		apiUrl: access.apiUrl,
		fetch,
	});
	const now = new Date();
	const verdicts = {
		V1: await attempt(async () =>
			manualLanesVerdict(
				await readManualLanes(http, repository, manualLanes(), now.getTime()),
				now.getTime(),
			),
		),
	};
	return reportVerdicts(verdicts, {
		http,
		repository,
		env,
		now,
		guide: GUIDE,
		dryRun: env.MANUAL_LANES_DRY_RUN === "true",
	});
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href)
	process.exitCode = await main();
