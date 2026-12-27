#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
	asList,
	asNumber,
	asObject,
	asText,
	createHttp,
	githubApiAccess,
	givingWay,
	type Http,
	parseJobs,
} from "./ci-health.mts";
import { type Lane, loadLanes } from "./ci-lanes.mts";
import { PROOF_LANE, proofInputsVerdict } from "./proof-inputs.mts";
import { attempt, reportVerdicts, type Verdict } from "./signal-issues.mts";

const DISPATCH = "workflow_dispatch";
const SCHEDULE = "schedule";
const WORKFLOWS_DIR = ".github/workflows";
const VERIFICATION_WORKFLOW = `${WORKFLOWS_DIR}/verification.yml`;
const DAY_MS = 86_400_000;
export const MAX_PASS_AGE_DAYS = 30;
export const MAX_NIGHTLY_PASS_AGE_DAYS = 3;
export const MAX_WEEKLY_PASS_AGE_DAYS = 15;
export const MONITOR_WORKFLOW = `${WORKFLOWS_DIR}/ci-health.yml`;
const RUNS_PER_PAGE = 100;
const VERDICTS = ["success", "failure", "timed_out", "startup_failure"];
const MAX_RUN_PAGES = 5;
const GUIDE =
	"See docs/ci/health-monitor.md (manual-only checks, scheduled checks and formal proofs) for what this signal means and what to do.";

export type ManualCheck = Readonly<{
	id: string;
	workflow: string;
	job: string | undefined;
	runTitle: string | undefined;
	needsRecentPass: boolean;
	schedule?: Readonly<{ maxPassAgeDays: number; dispatchCounts: boolean }>;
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

export function isManualOnly(source: Pick<Lane, "events">): boolean {
	return (
		source.events.length > 0 &&
		source.events.every((event) => event === DISPATCH)
	);
}

export function workflowEvents(workflow: string): readonly string[] {
	const [, block] = /^on:\n((?:(?: .*)?\n)+)/mu.exec(workflow) ?? [];
	const events = [...(block ?? "").matchAll(/^ {2}(\w+):/gmu)].flatMap(
		([, event]) => event ?? [],
	);
	if (events.length === 0)
		throw new Error("a workflow must list its events as keys under `on:`");
	return events;
}

export function scheduledSuites(verification: string): ReadonlySet<string> {
	const title = /^run-name: (.+)$/mu.exec(verification)?.[1] ?? "";
	return new Set(
		workflowEvents(verification).includes("schedule")
			? suiteOptions(verification).filter((suite) =>
					title.includes(`'${suite}'`),
				)
			: [],
	);
}

export function startsUnattended(
	lane: Pick<Lane, "id" | "events">,
	verification = readFileSync(VERIFICATION_WORKFLOW, "utf8"),
): boolean {
	return !isManualOnly(lane) || scheduledSuites(verification).has(lane.id);
}

function dispatchInputs(workflow: string): string {
	return /^ {4}inputs:\n((?:(?: {6}.*)?\n)+)/mu.exec(workflow)?.[1] ?? "";
}

function needsAnswersToRun(workflow: string): boolean {
	return dispatchInputs(workflow)
		.split(/^ {6}(?=\S)/mu)
		.some(
			(input) =>
				/^ {8}required: true$/mu.test(input) && !/^ {8}default:/mu.test(input),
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
): ManualCheck {
	const verification = readWorkflow(VERIFICATION_WORKFLOW) ?? "";
	if (suiteOptions(verification).includes(lane.id)) {
		const title = /^run-name: (.+)$/mu.exec(verification)?.[1];
		const suite = /\$\{\{ inputs\.verification\b.*?\}\}/u.exec(
			title ?? "",
		)?.[0];
		const job = jobNames(verification).get("verify");
		if (!title || !suite || !job?.includes(suite))
			throw new Error(
				`${VERIFICATION_WORKFLOW}: the run and its verify job must name the suite`,
			);
		return {
			id: lane.id,
			workflow: VERIFICATION_WORKFLOW,
			job: job.replace(suite, lane.id),
			runTitle: title.replace(suite, lane.id),
			needsRecentPass: true,
		};
	}
	for (const source of [lane.from].flat()) {
		const [workflow = "", id = ""] = source.split("#");
		if (workflow === VERIFICATION_WORKFLOW) continue;
		const text = readWorkflow(workflow) ?? "";
		const job = jobNames(text).get(id);
		if (job !== undefined && /^ {2}workflow_dispatch:/mu.test(text))
			return {
				id: lane.id,
				workflow,
				job,
				runTitle: undefined,
				needsRecentPass: true,
			};
	}
	throw new Error(
		`${lane.id} runs only on manual dispatch, but no workflow can dispatch it; add it to the suites in ${VERIFICATION_WORKFLOW}`,
	);
}

export function dispatchedWorkflows(
	workflows: Readonly<Record<string, string>>,
): ManualCheck[] {
	return Object.entries(workflows).flatMap(([workflow, text]) =>
		workflow !== VERIFICATION_WORKFLOW &&
		isManualOnly({ events: workflowEvents(text) })
			? {
					id: workflow.slice(WORKFLOWS_DIR.length + 1),
					workflow,
					job: undefined,
					runTitle: undefined,
					needsRecentPass: !needsAnswersToRun(text),
				}
			: [],
	);
}

function needsAttention(check: ManualCheck, state: LaneState): boolean {
	return (
		state.kind === "red" || (check.needsRecentPass && state.kind !== "passed")
	);
}

function passAgeLimit(check: ManualCheck): number {
	return check.schedule?.maxPassAgeDays ?? MAX_PASS_AGE_DAYS;
}

export function laneState(
	outcomes: readonly Outcome[],
	nowMs: number,
	maxPassAgeDays = MAX_PASS_AGE_DAYS,
): LaneState {
	const newestFirst = [...outcomes].sort(
		(a, b) => Date.parse(b.at) - Date.parse(a.at),
	);
	const latest = newestFirst[0];
	if (!latest) return { kind: "never run" };
	const pass = newestFirst.find((outcome) => outcome.passed);
	if (!latest.passed || !pass) return { kind: "red", failure: latest, pass };
	const stale = ageInDays(pass, nowMs) > maxPassAgeDays;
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

function dispatchCommand({ id, workflow, runTitle }: ManualCheck): string {
	const file = workflow.split("/").at(-1);
	return `gh workflow run ${file} --ref main${runTitle === undefined ? "" : ` -f verification=${id}`}`;
}

function describeAction(check: ManualCheck, state: LaneState): string {
	if (!check.needsRecentPass)
		return "; an operation that needs inputs, so only a failure counts";
	if (!needsAttention(check, state)) return "";
	return check.schedule?.dispatchCounts === false
		? ". Only a scheduled run that passes clears it"
		: `. Run it: \`${dispatchCommand(check)}\``;
}

export function manualLanesVerdict(
	lanes: readonly Readonly<{ lane: ManualCheck; state: LaneState }>[],
	nowMs: number,
	kind: "manual-only" | "scheduled" = "manual-only",
): Verdict {
	const attention = (["red", "stale", "never run"] as const).flatMap((kind) => {
		const ids = lanes
			.filter(
				({ lane, state }) => state.kind === kind && needsAttention(lane, state),
			)
			.map(({ lane }) => lane.id);
		return ids.length > 0 ? [`${ids.length} ${kind} (${ids.join(", ")})`] : [];
	});
	return {
		state: attention.length > 0 ? "breach" : "clear",
		summary:
			attention.length > 0
				? `${kind} checks: ${attention.join("; ")}`
				: `no ${kind} check is red, and each of the ${lanes.filter(({ lane }) => lane.needsRecentPass).length} that should pass did so on main in the last ${kind === "scheduled" ? `${MAX_NIGHTLY_PASS_AGE_DAYS} days, or ${MAX_WEEKLY_PASS_AGE_DAYS} for a weekly one` : `${MAX_PASS_AGE_DAYS} days`}`,
		evidence: lanes.map(
			({ lane, state }) =>
				`\`${lane.id}\`: ${describeState(state, nowMs)}${describeAction(lane, state)}`,
		),
	};
}

function countedEvent({ schedule, workflow }: ManualCheck): string | undefined {
	if (!schedule)
		return workflow === VERIFICATION_WORKFLOW ? undefined : DISPATCH;
	return schedule.dispatchCounts ? undefined : SCHEDULE;
}

async function readOutcomes(
	http: Http,
	repository: string,
	workflow: string,
	lanes: readonly ManualCheck[],
): Promise<ReadonlyMap<string, readonly Outcome[]>> {
	const outcomes = new Map<string, Outcome[]>();
	for (const { id } of lanes) outcomes.set(id, []);
	const file = workflow.split("/").at(-1);
	const [counted] = lanes.map(countedEvent);
	const event = counted === undefined ? "" : `event=${counted}&`;
	for (let page = 1; ; page += 1) {
		const listed = asObject(
			await http.github(
				`/repos/${repository}/actions/workflows/${file}/runs?${event}branch=main&status=completed&per_page=${RUNS_PER_PAGE}&page=${page}`,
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
			const jobs = waiting.some(({ job }) => job !== undefined)
				? parseJobs(
						await http.github(
							`/repos/${repository}/actions/runs/${id}/jobs?per_page=100`,
						),
					)
				: [];
			const wholeRun = {
				conclusion: asText(run?.conclusion) ?? "",
				completedAt: asText(run?.updated_at) ?? "",
				htmlUrl: asText(run?.html_url) ?? "",
			};
			for (const lane of waiting) {
				const ended =
					lane.job === undefined
						? [wholeRun]
						: jobs.filter(({ name }) => name === lane.job);
				const verdict = ended.find(({ conclusion }) =>
					VERDICTS.includes(conclusion),
				);
				if (verdict)
					outcomes.get(lane.id)?.push({
						passed: verdict.conclusion === "success",
						sha: asText(run?.head_sha) ?? "",
						at: verdict.completedAt,
						url: verdict.htmlUrl,
					});
			}
		}
		const complete = [...outcomes.values()].every((found) =>
			found.some((outcome) => outcome.passed),
		);
		if (complete || runs.length < RUNS_PER_PAGE) return outcomes;
		if (page === MAX_RUN_PAGES)
			throw new Error(
				`${workflow}: the newest ${page * RUNS_PER_PAGE} runs do not show a pass of every lane`,
			);
	}
}

export async function readManualLanes(
	http: Http,
	repository: string,
	lanes: readonly ManualCheck[],
	nowMs: number,
): Promise<Readonly<{ lane: ManualCheck; state: LaneState }>[]> {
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
		state: laneState(byWorkflow.get(lane.id) ?? [], nowMs, passAgeLimit(lane)),
	}));
}

function schedulePassAgeLimit(workflow: string, text: string): number {
	const crons = [
		...text.matchAll(/^ {4}- cron: (["']?)(.+?)\1(?:\s+#.*)?$/gmu),
	].map(([, , cron = ""]) => cron.trim().split(/\s+/u));
	const limits = crons.map(([, , dayOfMonth, month, dayOfWeek]) => {
		if (dayOfMonth !== "*" || month !== "*" || dayOfWeek === undefined)
			throw new Error(
				`${workflow}: the monitor judges daily and weekly schedules only; use * for the day of the month and the month`,
			);
		return dayOfWeek === "*"
			? MAX_NIGHTLY_PASS_AGE_DAYS
			: MAX_WEEKLY_PASS_AGE_DAYS;
	});
	if (limits.length === 0)
		throw new Error(
			`${workflow}: a schedule must list its times as \`- cron:\` entries`,
		);
	return Math.min(...limits);
}

export function scheduledChecks(
	workflows: Readonly<Record<string, string>>,
): ManualCheck[] {
	return Object.entries(workflows).flatMap(([workflow, text]) => {
		const events = workflowEvents(text);
		if (workflow === MONITOR_WORKFLOW || !events.includes(SCHEDULE)) return [];
		return [
			{
				id: workflow.slice(WORKFLOWS_DIR.length + 1),
				workflow,
				job: undefined,
				runTitle: undefined,
				needsRecentPass: true,
				schedule: {
					maxPassAgeDays: schedulePassAgeLimit(workflow, text),
					dispatchCounts:
						events.includes(DISPATCH) &&
						events.every((event) => [SCHEDULE, DISPATCH].includes(event)) &&
						dispatchInputs(text) === "",
				},
			},
		];
	});
}

export function readWorkflows(): Readonly<Record<string, string>> {
	return Object.fromEntries(
		readdirSync(WORKFLOWS_DIR)
			.filter((file) => /\.ya?ml$/u.test(file))
			.sort()
			.map((file) => {
				const path = `${WORKFLOWS_DIR}/${file}`;
				return [path, readFileSync(path, "utf8")];
			}),
	);
}

export function manualChecks(): ManualCheck[] {
	const read = (path: string) =>
		existsSync(path) ? readFileSync(path, "utf8") : undefined;
	const lanes = loadLanes().filter(isManualOnly);
	const laneIds = lanes.map(({ id }) => id);
	const suites = suiteOptions(read(VERIFICATION_WORKFLOW) ?? "")
		.filter((id) => !laneIds.includes(id))
		.map((id) => ({ id, from: VERIFICATION_WORKFLOW }));
	return [
		...[...lanes, ...suites].map((source) => dispatchedLane(source, read)),
		...dispatchedWorkflows(readWorkflows()),
	];
}

export async function main(env: NodeJS.ProcessEnv = process.env) {
	const repository = env.GITHUB_REPOSITORY;
	if (!repository) throw new Error("set GITHUB_REPOSITORY");
	const access = githubApiAccess(env);
	const http = createHttp({
		token: access.token ?? "",
		apiUrl: access.apiUrl,
		fetch,
		reader: "manual-lanes",
	});
	const now = new Date();
	const manual = (async () =>
		readManualLanes(
			givingWay(http),
			repository,
			manualChecks(),
			now.getTime(),
		))();
	const verdicts = {
		V1: await attempt(async () =>
			manualLanesVerdict(await manual, now.getTime()),
		),
		V2: await attempt(async () =>
			manualLanesVerdict(
				await readManualLanes(
					http,
					repository,
					scheduledChecks(readWorkflows()),
					now.getTime(),
				),
				now.getTime(),
				"scheduled",
			),
		),
		V3: await attempt(async () => {
			const proofs = (await manual).find(({ lane }) => lane.id === PROOF_LANE);
			if (!proofs) throw new Error(`no manual-only lane is ${PROOF_LANE}`);
			const { lane, state } = proofs;
			return proofInputsVerdict(
				{
					id: lane.id,
					pass: state.kind === "never run" ? undefined : state.pass,
					command: dispatchCommand(lane),
				},
				now.getTime(),
			);
		}),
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
