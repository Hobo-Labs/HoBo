export const STRANDED_AFTER_SECONDS = 5 * 60;
export const BACKLOG_STRANDED_AFTER_SECONDS = 10 * 60;
export const MAX_REROUTES_PER_SWEEP = 10;
export const MAX_REROUTE_ATTEMPT = 3;
export const CANCEL_SETTLE_SECONDS = 120;
export const CANCEL_POLL_SECONDS = 10;
export const READ_ATTEMPTS = 4;
export const READ_BACKOFF_SECONDS = 1;
export const RECOVERY_LOOKBACK_SECONDS = 24 * 60 * 60;
export const SIBLING_RUNS = 30;
export const GITHUB_HOSTED_RUNNER_GROUP = "GitHub Actions";

const RUNS_PER_PAGE = 100;
const MAX_CANCELLED_PAGES = 3;
const MAX_ANNOTATED_JOBS = 3;
const FABRIC_WORKFLOW_PATH = ".github/workflows/hobo-ci.yml";

export const SWEPT_WORKFLOW_PATHS: ReadonlySet<string> = new Set([
	FABRIC_WORKFLOW_PATH,
	".github/workflows/release-ts-autocode.yml",
	".github/workflows/relay-deploy.yml",
	".github/workflows/release-hobo.yml",
	".github/workflows/pricing-ci.yml",
]);

const REROUTABLE_EVENTS: ReadonlySet<string> = new Set([
	"pull_request",
	"push",
	"workflow_dispatch",
	"schedule",
]);
const REPLACED_BY_A_NEWER_RUN: ReadonlySet<string> = new Set([
	"pull_request",
	"schedule",
	"workflow_run",
]);
const GITHUB_HOSTED_IMAGE = /^(?:ubuntu|windows|macos)-[\w.-]+$/iu;
const CANCELLED_BY = /^The run was canceled (?:forcefully )?by @(\S+)\.$/u;
const RATE_LIMIT_MESSAGE = /rate limit/iu;
const SECONDARY_LIMIT_MESSAGE = /secondary rate limit/iu;
const FINAL_READ_FAILURE = / answered (?:404|410|422)$/u;

type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| { readonly [key: string]: JsonValue };
type JsonObject = { readonly [key: string]: JsonValue };

const tagOf = Object.prototype.toString;
const asObject = (value: JsonValue | undefined): JsonObject | undefined =>
	tagOf.call(value) === "[object Object]" ? (value as JsonObject) : undefined;
const asText = (value: JsonValue | undefined): string | undefined =>
	tagOf.call(value) === "[object String]" ? (value as string) : undefined;
const asNumber = (value: JsonValue | undefined): number | undefined =>
	tagOf.call(value) === "[object Number]" ? (value as number) : undefined;
const asList = (value: JsonValue | undefined): readonly JsonValue[] =>
	Array.isArray(value) ? value : [];
const parseJson = (text: string): JsonValue | undefined => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};
type Outcome<Value> =
	| Readonly<{ ok: true; value: Value }>
	| Readonly<{ ok: false; failure: string }>;
async function outcomeOf<Value>(
	step: () => Promise<Value>,
): Promise<Outcome<Value>> {
	try {
		return { ok: true, value: await step() };
	} catch (error) {
		return {
			ok: false,
			failure: error instanceof Error ? error.message : String(error),
		};
	}
}
const secondsBetween = (fromMs: number, toMs: number) =>
	Math.max(0, Math.floor((toMs - fromMs) / 1000));
const githubHostedOnly = (labels: readonly string[]) =>
	labels.length > 0 && labels.every((label) => GITHUB_HOSTED_IMAGE.test(label));

export type SweptRun = Readonly<{
	id: number;
	event: string;
	path: string;
	attempt: number;
	name: string;
	branch?: string | undefined;
	headRepositoryId?: number | undefined;
	startedAtMs?: number | undefined;
}>;

type CancelledRun = SweptRun & Readonly<{ branch: string; endedAtMs: number }>;

export type SweptJob = Readonly<{
	id?: number | undefined;
	labels: readonly string[];
	createdAtMs: number;
	startedAtMs?: number | undefined;
	abandonedAtMs?: number | undefined;
	runnerGroup?: string | undefined;
	cancelled?: boolean | undefined;
}>;

export type StrandedRun = Readonly<{
	run: SweptRun;
	label: string;
	waitedSeconds: number;
	why: "no-pickup" | "backlog" | "misbound";
}>;

export type RerouteReport = Readonly<{
	run: Pick<SweptRun, "id" | "path" | "attempt">;
	label: string;
	waitedSeconds: number;
	why: StrandedRun["why"] | "interrupted";
	action: string;
}>;

export type GithubAllowance = Readonly<{
	limit: number;
	remaining: number;
	resetAtMs: number;
}>;

export function githubAllowance(headers: Headers): GithubAllowance | undefined {
	const [limit, remaining, reset] = ["limit", "remaining", "reset"].map(
		(name) => {
			const value = headers.get(`x-ratelimit-${name}`) ?? "";
			return /^\d+$/u.test(value) ? Number(value) : undefined;
		},
	);
	return limit === undefined || remaining === undefined || reset === undefined
		? undefined
		: { limit, remaining, resetAtMs: reset * 1000 };
}

export type GithubThrottle = Readonly<{
	kind: "allowance-spent" | "secondary-limit";
	detail: string;
}>;

export function githubThrottle(
	status: number,
	headers: Headers,
	body: string,
): GithubThrottle | undefined {
	const named = RATE_LIMIT_MESSAGE.test(body);
	if (status !== 429 && !(status === 403 && named)) return undefined;
	const allowance = githubAllowance(headers);
	const spent = named
		? !SECONDARY_LIMIT_MESSAGE.test(body)
		: allowance?.remaining === 0;
	if (spent)
		return {
			kind: "allowance-spent",
			detail: allowance
				? `the shared GitHub API allowance of ${allowance.limit} requests an hour is spent until ${new Date(allowance.resetAtMs).toISOString()}`
				: "the shared hourly GitHub API allowance is spent",
		};
	const retryAfter = headers.get("retry-after");
	return {
		kind: "secondary-limit",
		detail: `GitHub's secondary rate limit refused the request${retryAfter ? `, retry after ${retryAfter}` : ""}`,
	};
}

export class GithubThrottled extends Error {
	readonly throttle: GithubThrottle;
	constructor(request: string, status: number, throttle: GithubThrottle) {
		super(`${request} answered ${status}: ${throttle.detail}`);
		this.name = "GithubThrottled";
		this.throttle = throttle;
	}
}

export type ActionsClient = Readonly<{
	get: (path: string) => Promise<JsonValue>;
	post: (
		path: string,
		body?: Readonly<Record<string, string>>,
	) => Promise<Response>;
}>;

export function actionsClient(input: {
	fetch: typeof fetch;
	sleep: (seconds: number) => Promise<void>;
	apiUrl: string;
	repository: string;
	token: string;
	onAllowance?: (allowance: GithubAllowance) => void;
}): ActionsClient {
	const base = `${input.apiUrl.replace(/\/$/u, "")}/repos/${input.repository}`;
	const headers = {
		accept: "application/vnd.github+json",
		authorization: `Bearer ${input.token}`,
		"user-agent": "hobo-ci-reroute",
		"x-github-api-version": "2022-11-28",
	};
	let spent: GithubThrottled | undefined;
	const refusal = async (path: string, response: Response) => {
		const throttle = githubThrottle(
			response.status,
			response.headers,
			await response.text(),
		);
		if (!throttle) return new Error(`${path} answered ${response.status}`);
		const throttled = new GithubThrottled(path, response.status, throttle);
		if (throttle.kind === "allowance-spent") spent = throttled;
		return throttled;
	};
	return {
		get: async (path) => {
			for (let attempt = 1; ; attempt += 1) {
				if (spent) throw spent;
				let failure: Error;
				let transient = true;
				try {
					const response = await input.fetch(`${base}${path}`, { headers });
					const allowance = githubAllowance(response.headers);
					if (allowance) input.onAllowance?.(allowance);
					if (response.ok) return parseJson(await response.text()) ?? null;
					failure = await refusal(path, response);
					transient =
						response.status >= 500 ||
						(failure instanceof GithubThrottled && failure !== spent);
				} catch (error) {
					failure = error instanceof Error ? error : new Error(String(error));
				}
				if (!transient || attempt >= READ_ATTEMPTS) throw failure;
				await input.sleep(READ_BACKOFF_SECONDS * 2 ** (attempt - 1));
			}
		},
		post: (path, body) => {
			const init: RequestInit = { method: "POST", headers };
			if (body) init.body = JSON.stringify(body);
			return input.fetch(`${base}${path}`, init);
		},
	};
}

export async function refusedForGood(response: Response): Promise<boolean> {
	return (
		response.status < 500 &&
		!githubThrottle(response.status, response.headers, await response.text())
	);
}

export const headRepositoryId = (run: JsonObject): number | undefined =>
	asNumber(asObject(run.head_repository)?.id);

const differentRepositories = (
	left: number | undefined,
	right: number | undefined,
) => left !== undefined && right !== undefined && left !== right;

function routedRun(entry: JsonValue): CancelledRun | undefined {
	const run = asObject(entry);
	const id = asNumber(run?.id);
	const path = asText(run?.path);
	const event = asText(run?.event);
	if (!run || id === undefined || !path || !event) return undefined;
	if (!SWEPT_WORKFLOW_PATHS.has(path)) return undefined;
	const startedAtMs = Date.parse(
		asText(run.run_started_at) ?? asText(run.created_at) ?? "",
	);
	const routed = {
		id,
		event,
		path,
		attempt: asNumber(run.run_attempt) ?? 1,
		name: asText(run.name) ?? path,
		branch: asText(run.head_branch) ?? "",
		headRepositoryId: headRepositoryId(run),
		endedAtMs: Date.parse(asText(run.updated_at) ?? ""),
	};
	return Number.isFinite(startedAtMs) ? { ...routed, startedAtMs } : routed;
}

export function sweptRuns(page: JsonValue | undefined): SweptRun[] {
	return asList(asObject(page)?.workflow_runs).flatMap((entry) => {
		const run = routedRun(entry);
		return run && asObject(entry)?.status !== "completed" ? [run] : [];
	});
}

function cancelledRuns(page: JsonValue | undefined): CancelledRun[] {
	return asList(asObject(page)?.workflow_runs).flatMap((entry) => {
		const run = routedRun(entry);
		const view = asObject(entry);
		return run &&
			view?.status === "completed" &&
			view.conclusion === "cancelled" &&
			Number.isFinite(run.endedAtMs)
			? [run]
			: [];
	});
}

export function sweptJobs(page: JsonValue | undefined): SweptJob[] {
	return asList(asObject(page)?.jobs).flatMap((entry) => {
		const job = asObject(entry);
		const createdAtMs = Date.parse(asText(job?.created_at) ?? "");
		if (!job || Number.isNaN(createdAtMs)) return [];
		const seen = {
			id: asNumber(job.id),
			labels: asList(job.labels).flatMap((label) => asText(label) ?? []),
			createdAtMs,
			cancelled: job.conclusion === "cancelled",
		};
		if (job.status === "queued") return [seen];
		const completedAtMs = Date.parse(asText(job.completed_at) ?? "");
		if (!asText(job.runner_name))
			return seen.cancelled && Number.isFinite(completedAtMs)
				? [{ ...seen, abandonedAtMs: completedAtMs }]
				: [];
		const startedAtMs = Date.parse(asText(job.started_at) ?? "");
		return Number.isNaN(startedAtMs)
			? []
			: [
					{
						...seen,
						startedAtMs,
						runnerGroup: asText(job.runner_group_name) || undefined,
					},
				];
	});
}

export function sweptLabels(config: string | undefined): ReadonlySet<string> {
	const parsed = asObject(parseJson(config ?? ""));
	const routing = asObject(parsed?.runnerRouting);
	const labels = asObject(routing?.labels);
	const own = [labels?.fleet, labels?.trunk, labels?.local].flatMap(
		(label) => asText(label) ?? [],
	);
	const github = asText(labels?.github)?.toLowerCase();
	if (own.length !== 3 || !github) return new Set();
	const external = [
		...asList(routing?.externalPools).map((pool) => asObject(pool)?.labels),
		...asList(parsed?.integrations).flatMap((entry) => {
			const integration = asObject(entry);
			return integration && integration.enabled !== false
				? [integration.runsOn]
				: [];
		}),
	].flatMap((list) => asList(list).flatMap((label) => asText(label) ?? []));
	return new Set(
		[...own, ...external]
			.map((label) => label.toLowerCase())
			.filter((label) => label !== github && !githubHostedOnly([label])),
	);
}

export function mayHoldStrandedJobs(
	runs: readonly SweptRun[],
	nowMs: number,
): boolean {
	return runs.some(
		(run) =>
			REROUTABLE_EVENTS.has(run.event) &&
			(run.startedAtMs === undefined ||
				secondsBetween(run.startedAtMs, nowMs) >= STRANDED_AFTER_SECONDS),
	);
}

export function labelProgressing(
	jobs: readonly SweptJob[],
	label: string,
	nowMs: number,
	windowSeconds = STRANDED_AFTER_SECONDS,
): boolean {
	return jobs.some(
		(job) =>
			job.labels.length === 1 &&
			job.labels[0]?.toLowerCase() === label &&
			job.startedAtMs !== undefined &&
			secondsBetween(job.startedAtMs, nowMs) <= windowSeconds,
	);
}

const misboundJob = (jobs: readonly SweptJob[]) =>
	jobs.find(
		(job) =>
			job.startedAtMs !== undefined &&
			job.runnerGroup !== undefined &&
			job.runnerGroup !== GITHUB_HOSTED_RUNNER_GROUP &&
			githubHostedOnly(job.labels),
	);

function sweptLabelOf(
	run: SweptRun,
	job: SweptJob,
	labels: ReadonlySet<string>,
): string | undefined {
	const label = job.labels[0]?.toLowerCase();
	return job.labels.length === 1 &&
		label !== undefined &&
		job.startedAtMs === undefined &&
		(labels.has(label) ||
			(run.path === FABRIC_WORKFLOW_PATH && !githubHostedOnly(job.labels)))
		? label
		: undefined;
}

export function strandedRuns(input: {
	runs: readonly SweptRun[];
	jobsByRun: ReadonlyMap<number, readonly SweptJob[]>;
	probeJobs: readonly SweptJob[];
	labels: ReadonlySet<string>;
	nowMs: number;
}): StrandedRun[] {
	const everyJob = [
		...input.probeJobs,
		...[...input.jobsByRun.values()].flat(),
	];
	const stranded: StrandedRun[] = [];
	for (const run of input.runs) {
		if (!REROUTABLE_EVENTS.has(run.event)) continue;
		const jobs = input.jobsByRun.get(run.id) ?? [];
		const misbound = misboundJob(jobs);
		if (misbound?.startedAtMs !== undefined) {
			stranded.push({
				run,
				label: misbound.labels.join(","),
				waitedSeconds: secondsBetween(misbound.startedAtMs, input.nowMs),
				why: "misbound",
			});
			continue;
		}
		const worst = jobs
			.flatMap((job): Omit<StrandedRun, "run">[] => {
				const label = sweptLabelOf(run, job, input.labels);
				if (label === undefined || job.abandonedAtMs !== undefined) return [];
				const waitedSeconds = secondsBetween(job.createdAtMs, input.nowMs);
				if (
					waitedSeconds >= STRANDED_AFTER_SECONDS &&
					!labelProgressing(everyJob, label, input.nowMs)
				)
					return [{ label, waitedSeconds, why: "no-pickup" }];
				return waitedSeconds >= BACKLOG_STRANDED_AFTER_SECONDS
					? [{ label, waitedSeconds, why: "backlog" }]
					: [];
			})
			.sort((left, right) => right.waitedSeconds - left.waitedSeconds)[0];
		if (worst) stranded.push({ run, ...worst });
	}
	return stranded.sort(
		(left, right) => right.waitedSeconds - left.waitedSeconds,
	);
}

export function siblingVerdict(
	run: Pick<SweptRun, "id" | "event" | "headRepositoryId">,
	siblingPage: JsonValue,
): "free" | "left-for-newer-run" | "held-for-unfinished-run" {
	const others = asList(asObject(siblingPage)?.workflow_runs).flatMap(
		(entry) => {
			const other = asObject(entry);
			const id = asNumber(other?.id);
			return other &&
				id !== undefined &&
				id !== run.id &&
				!differentRepositories(run.headRepositoryId, headRepositoryId(other))
				? [{ id, event: other.event, finished: other.status === "completed" }]
				: [];
		},
	);
	if (
		REPLACED_BY_A_NEWER_RUN.has(run.event) &&
		others.some((other) => other.id > run.id && other.event === run.event)
	)
		return "left-for-newer-run";
	return others.some((other) => !other.finished)
		? "held-for-unfinished-run"
		: "free";
}

export type SweepInput = Readonly<{
	client: ActionsClient;
	labels: ReadonlySet<string>;
	interruptedSinceMs: number;
	carried: readonly number[];
	cancelledBy: ReadonlySet<string>;
	dryRun: boolean;
	now: () => number;
	sleep: (seconds: number) => Promise<void>;
	report: (report: RerouteReport) => void;
	log: (line: string) => void;
	deadlineMs?: number | undefined;
}>;

export type SweepResult = Readonly<{
	unfinished: number;
	stranded: number;
	rerouted: number;
	failed: number;
	held: readonly number[];
}>;

const workflowRuns = (path: string) =>
	`/actions/workflows/${path.split("/").at(-1)}/runs`;

async function readUnlessGone(
	client: ActionsClient,
	path: string,
): Promise<JsonValue> {
	const read = await outcomeOf(() => client.get(path));
	if (read.ok) return read.value;
	if (FINAL_READ_FAILURE.test(read.failure)) return null;
	throw new Error(read.failure);
}

async function listCancelledRuns(
	input: SweepInput,
	event: string,
): Promise<CancelledRun[]> {
	const since = new Date(
		input.interruptedSinceMs - RECOVERY_LOOKBACK_SECONDS * 1000,
	).toISOString();
	const found: CancelledRun[] = [];
	for (let page = 1; page <= MAX_CANCELLED_PAGES; page += 1) {
		const body = await readUnlessGone(
			input.client,
			`/actions/runs?status=cancelled&event=${event}&created=${encodeURIComponent(`>=${since}`)}&per_page=${RUNS_PER_PAGE}&page=${page}`,
		);
		found.push(...cancelledRuns(body));
		if (asList(asObject(body)?.workflow_runs).length < RUNS_PER_PAGE)
			return found;
	}
	input.log(
		`::warning title=hobo-ci-reroute-sweep::The newest ${MAX_CANCELLED_PAGES * RUNS_PER_PAGE} cancelled ${event} runs do not reach back to ${since}; an older run the sweep cancelled needs a manual re-run`,
	);
	return found;
}

async function interruptedRuns(
	input: SweepInput,
	unfinished: readonly SweptRun[],
): Promise<CancelledRun[]> {
	const listed: CancelledRun[] = [];
	for (const event of REROUTABLE_EVENTS)
		listed.push(...(await listCancelledRuns(input, event)));
	const found = new Map(
		listed
			.filter((run) => run.endedAtMs >= input.interruptedSinceMs)
			.map((run) => [run.id, run]),
	);
	for (const id of input.carried) {
		if (found.has(id)) continue;
		const read = await readUnlessGone(input.client, `/actions/runs/${id}`);
		for (const run of cancelledRuns({ workflow_runs: [read] }))
			found.set(id, run);
	}
	const known = [...unfinished, ...listed];
	return [...found.values()]
		.filter(
			(run) =>
				REROUTABLE_EVENTS.has(run.event) &&
				run.attempt < MAX_REROUTE_ATTEMPT &&
				!(
					REPLACED_BY_A_NEWER_RUN.has(run.event) &&
					known.some(
						(other) =>
							other.id > run.id &&
							other.path === run.path &&
							other.event === run.event &&
							other.branch === run.branch &&
							!differentRepositories(
								run.headRepositoryId,
								other.headRepositoryId,
							),
					)
				),
		)
		.sort((left, right) => left.id - right.id);
}

async function interruptedLabel(
	input: SweepInput,
	run: SweptRun,
): Promise<string | undefined> {
	const jobs = sweptJobs(
		await input.client.get(
			`/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
		),
	);
	const abandoned = jobs.find(
		(job) =>
			job.abandonedAtMs !== undefined &&
			sweptLabelOf(run, job, input.labels) !== undefined &&
			secondsBetween(job.createdAtMs, job.abandonedAtMs) >=
				STRANDED_AFTER_SECONDS,
	);
	const evidence = misboundJob(jobs) ?? abandoned;
	if (!evidence) return undefined;
	const annotated = [evidence, ...jobs.filter((job) => job !== evidence)]
		.flatMap((job) => (job.cancelled && job.id !== undefined ? [job.id] : []))
		.slice(0, MAX_ANNOTATED_JOBS);
	for (const id of annotated) {
		const annotations = await input.client.get(
			`/check-runs/${id}/annotations?per_page=100`,
		);
		if (
			asList(annotations).some((entry) =>
				input.cancelledBy.has(
					CANCELLED_BY.exec(asText(asObject(entry)?.message) ?? "")?.[1] ?? "",
				),
			)
		)
			return evidence.labels.join(",");
	}
	return undefined;
}

type RunState = Readonly<{
	finished: boolean;
	succeeded: boolean;
	attempt: number | undefined;
}>;

export async function sweepStrandedRuns(
	input: SweepInput,
): Promise<SweepResult> {
	const { client } = input;
	const unfinished = new Map<number, SweptRun>();
	for (const status of ["queued", "in_progress"])
		for (const run of sweptRuns(
			await client.get(`/actions/runs?status=${status}&per_page=100`),
		))
			unfinished.set(run.id, run);
	const runs = [...unfinished.values()];
	const held: number[] = [];
	let failed = 0;
	let rerouted = 0;
	let changed = 0;

	const stateOf = async (id: number): Promise<RunState> => {
		const run = asObject(await client.get(`/actions/runs/${id}`));
		return {
			finished: run?.status === "completed",
			succeeded: run?.conclusion === "success",
			attempt: asNumber(run?.run_attempt),
		};
	};
	const movedOn = (run: SweptRun, state: RunState) =>
		state.attempt !== undefined && state.attempt > run.attempt;
	const rerun = async (
		run: SweptRun,
		action: string,
		retryRefusal: boolean,
	) => {
		const response = await client.post(`/actions/runs/${run.id}/rerun`);
		if (response.ok) {
			rerouted += 1;
			return action;
		}
		const state = await stateOf(run.id).catch(() => undefined);
		if (state && movedOn(run, state)) return "rerouted-elsewhere";
		if (retryRefusal || !(await refusedForGood(response))) failed += 1;
		return `rerun-answered-${response.status}`;
	};

	const recoverInterrupted = async () => {
		const rerunGroups = new Set<string>();
		const settle = async (run: CancelledRun): Promise<string> => {
			const group = `${run.path}@${run.headRepositoryId}:${run.branch}`;
			if (rerunGroups.has(group)) return "held-for-unfinished-run";
			const verdict = siblingVerdict(
				run,
				await client.get(
					`${workflowRuns(run.path)}?branch=${encodeURIComponent(run.branch)}&per_page=${SIBLING_RUNS}`,
				),
			);
			if (verdict !== "free") return verdict;
			if (input.dryRun) return "dry-run";
			if (changed >= MAX_REROUTES_PER_SWEEP) {
				failed += 1;
				return "left-for-next-sweep";
			}
			changed += 1;
			const action = await rerun(run, "rerouted", false);
			if (action === "rerouted") rerunGroups.add(group);
			return action;
		};
		for (const run of await interruptedRuns(input, runs)) {
			let label = "";
			const report = (action: string) =>
				input.report({
					run,
					label,
					waitedSeconds: secondsBetween(run.endedAtMs, input.now()),
					why: "interrupted",
					action,
				});
			const outcome = await outcomeOf(async () => {
				const found = await interruptedLabel(input, run);
				if (found === undefined) return undefined;
				label = found;
				return settle(run);
			});
			if (!outcome.ok) {
				if (!FINAL_READ_FAILURE.test(outcome.failure)) failed += 1;
				report(`errored-${outcome.failure}`);
				continue;
			}
			if (outcome.value === undefined) continue;
			const waiting = outcome.value === "held-for-unfinished-run";
			const expired =
				waiting &&
				secondsBetween(run.endedAtMs, input.now()) > RECOVERY_LOOKBACK_SECONDS;
			if (waiting && !expired) held.push(run.id);
			report(expired ? "left-for-age-limit" : outcome.value);
		}
	};
	const recovery = await outcomeOf(recoverInterrupted);
	if (!recovery.ok) {
		failed += 1;
		input.log(
			`reroute-stranded: reading cancelled runs failed: ${recovery.failure}`,
		);
	}

	const jobsByRun = new Map<number, readonly SweptJob[]>();
	if (mayHoldStrandedJobs(runs, input.now()))
		for (const run of runs)
			jobsByRun.set(
				run.id,
				sweptJobs(
					await client.get(
						`/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
					),
				),
			);
	const stranded = strandedRuns({
		runs,
		jobsByRun,
		probeJobs: [],
		labels: input.labels,
		nowMs: input.now(),
	});
	input.log(
		`reroute-stranded: ${runs.length} unfinished routed run(s), ${stranded.length} stranded on ${[...input.labels].join(", ")}${input.dryRun ? " (dry run)" : ""}`,
	);

	const beforeDeadline = (seconds: number) =>
		input.deadlineMs === undefined ||
		input.now() + seconds * 1000 < input.deadlineMs;
	const report =
		({ run, label, waitedSeconds, why }: StrandedRun) =>
		(action: string) =>
			input.report({ run, label, waitedSeconds, why, action });
	const guarded = async (
		found: StrandedRun,
		step: () => Promise<string | undefined>,
	): Promise<boolean> => {
		const outcome = await outcomeOf(step);
		if (!outcome.ok) failed += 1;
		const action = outcome.ok ? outcome.value : `errored-${outcome.failure}`;
		if (action === undefined) return true;
		report(found)(action);
		return false;
	};
	const pending = new Set<StrandedRun>();
	for (const found of stranded.slice(0, MAX_REROUTES_PER_SWEEP - changed)) {
		const { run } = found;
		const cancelling = await guarded(found, async () => {
			if (run.attempt >= MAX_REROUTE_ATTEMPT) return "left-for-attempt-limit";
			if (input.dryRun) return "dry-run";
			if (!beforeDeadline(CANCEL_SETTLE_SECONDS)) return "left-for-next-sweep";
			const state = await stateOf(run.id);
			if (movedOn(run, state)) return "rerouted-elsewhere";
			if (state.finished) return "finished-first";
			const cancel = await client.post(`/actions/runs/${run.id}/cancel`);
			if (cancel.ok || cancel.status === 409) return undefined;
			failed += 1;
			return `cancel-answered-${cancel.status}`;
		});
		if (cancelling) pending.add(found);
	}
	const settleAll = async (action: string) => {
		for (
			let waited = 0;
			pending.size > 0 && waited <= CANCEL_SETTLE_SECONDS;
			waited += CANCEL_POLL_SECONDS
		) {
			for (const found of pending) {
				const { run } = found;
				const state = await stateOf(run.id).catch(() => undefined);
				if (!state || !(state.finished || movedOn(run, state))) continue;
				pending.delete(found);
				await guarded(found, async () => {
					if (movedOn(run, state)) return "rerouted-elsewhere";
					if (state.succeeded) return "finished-first";
					return rerun(run, action, true);
				});
			}
			if (pending.size === 0 || !beforeDeadline(CANCEL_POLL_SECONDS)) return;
			await input.sleep(CANCEL_POLL_SECONDS);
		}
	};
	await settleAll("rerouted");
	for (const { run } of pending) {
		const forced = await outcomeOf(() =>
			client.post(`/actions/runs/${run.id}/force-cancel`),
		);
		if (!forced.ok)
			input.log(
				`reroute-stranded: force-cancel of ${run.id} failed: ${forced.failure}`,
			);
	}
	await settleAll("rerouted-after-force-cancel");
	for (const found of pending) {
		failed += 1;
		report(found)("cancel-did-not-settle");
	}
	return {
		unfinished: runs.length,
		stranded: stranded.length,
		rerouted,
		failed,
		held,
	};
}
