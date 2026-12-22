import {
	CAPTURE_TITLE,
	githubHostedOnly,
} from "../../.github/actions/ci-runner-preflight/runner-binding.mts";
import {
	asNumber,
	asObject,
	asText,
	type JsonValue,
	parseJson,
} from "./runner-routing.mts";

export const asList = (value: JsonValue | undefined): readonly JsonValue[] =>
	Array.isArray(value) ? value : [];

export const RECOVERY_LOOKBACK_SECONDS = 24 * 60 * 60;
export const HELD_RUNS_TITLE = "hobo-ci-held-runs";
export const LONGEST_RUN_SECONDS = 3 * 60 * 60;
export const MAX_FAILED_RUN_PAGES = 3;
export const RUNS_PER_PAGE = 100;
export const JOBS_PER_PAGE = 100;
export const SIBLING_RUNS = 30;
export const GITHUB_HOSTED_RUNNER_GROUP = "GitHub Actions";

export const RESULT_GATES: ReadonlySet<string> = new Set([
	"PR impact gate",
	"SDK publication gate",
]);

const REPLACED_BY_A_NEWER_RUN: ReadonlySet<string> = new Set([
	"pull_request",
	"schedule",
	"workflow_run",
]);
const FINAL_READ_FAILURE = / answered (?:404|410|422)$/u;
const HARMLESS_CONCLUSIONS: ReadonlySet<string> = new Set([
	"success",
	"skipped",
	"neutral",
	"cancelled",
]);

export type FailedRun = Readonly<{
	id: number;
	workflowId: number;
	path: string;
	event: string;
	branch: string;
	attempt: number;
	createdAtMs: number;
	completedAtMs: number;
}>;

type FailedJob = Readonly<{
	id: number;
	name: string;
	runner: string;
	suspect: boolean;
}>;

export type CaptureAction =
	| "rerouted"
	| "dry-run"
	| "left-for-age-limit"
	| "left-for-attempt-limit"
	| "left-for-other-failure"
	| "left-for-newer-run"
	| "left-for-next-sweep"
	| "held-for-unfinished-run"
	| `errored-${string}`
	| `rerun-answered-${number}`;

export type CaptureIo = Readonly<{
	get: (path: string) => Promise<JsonValue>;
	post: (path: string) => Promise<Response>;
	report: (
		run: FailedRun,
		runner: string,
		action: CaptureAction,
		waitedSeconds: number,
	) => void;
	log: (line: string) => void;
	nowMs: number;
	dryRun: boolean;
	maxAttempt: number;
	maxReruns: number;
}>;

export type EarlierSweep = Readonly<{
	id: number;
	sinceMs: number;
}>;

export function earlierSweep(
	successPage: JsonValue | undefined,
	windowSeconds: number,
	skippedTitle: string,
): EarlierSweep | undefined {
	const windowMs = windowSeconds * 1000;
	const sweeps = asList(asObject(successPage)?.workflow_runs).flatMap(
		(entry) => {
			const run = asObject(entry);
			const id = asNumber(run?.id);
			const createdAtMs = Date.parse(asText(run?.created_at) ?? "");
			return id === undefined ||
				Number.isNaN(createdAtMs) ||
				run?.conclusion !== "success" ||
				run.display_title === skippedTitle
				? []
				: [{ id, window: Math.floor(createdAtMs / windowMs) }];
		},
	);
	const newest = Math.max(...sweeps.map((sweep) => sweep.window));
	const ids = sweeps.flatMap((sweep) =>
		sweep.window === newest ? [sweep.id] : [],
	);
	return ids.length === 0
		? undefined
		: { id: Math.min(...ids), sinceMs: (newest - 1) * windowMs };
}

export async function heldBy(
	sweep: EarlierSweep,
	get: CaptureIo["get"],
): Promise<readonly number[] | undefined> {
	const jobs = asList(
		asObject(await get(`/actions/runs/${sweep.id}/jobs?filter=latest`))?.jobs,
	);
	for (const entry of jobs) {
		const job = asObject(entry);
		const id = asNumber(job?.id);
		if (id === undefined || job?.conclusion !== "success") continue;
		const annotations = asList(
			await get(`/check-runs/${id}/annotations?per_page=100`),
		);
		for (const found of annotations) {
			const annotation = asObject(found);
			if (annotation?.title !== HELD_RUNS_TITLE) continue;
			const held = parseJson(asText(annotation.message) ?? "");
			if (Array.isArray(held) && held.every(Number.isSafeInteger))
				return asList(held).flatMap((run) => asNumber(run) ?? []);
		}
	}
	return undefined;
}

export function failedRuns(page: JsonValue | undefined): FailedRun[] {
	return asList(asObject(page)?.workflow_runs).flatMap((entry) => {
		const run = asObject(entry);
		const id = asNumber(run?.id);
		const workflowId = asNumber(run?.workflow_id);
		const path = asText(run?.path);
		const event = asText(run?.event);
		const createdAtMs = Date.parse(asText(run?.created_at) ?? "");
		const completedAtMs = Date.parse(asText(run?.updated_at) ?? "");
		return id === undefined ||
			workflowId === undefined ||
			!path ||
			!event ||
			run?.status !== "completed" ||
			run.conclusion !== "failure" ||
			Number.isNaN(createdAtMs) ||
			Number.isNaN(completedAtMs)
			? []
			: [
					{
						id,
						workflowId,
						path,
						event,
						branch: asText(run.head_branch) ?? "",
						attempt: asNumber(run.run_attempt) ?? 1,
						createdAtMs,
						completedAtMs,
					},
				];
	});
}

export function recoveryCandidates(
	runs: readonly FailedRun[],
	sinceMs: number,
	held: ReadonlySet<number>,
): FailedRun[] {
	return runs
		.filter(
			(run) =>
				run.event !== "merge_group" &&
				(run.completedAtMs >= sinceMs || held.has(run.id)),
		)
		.sort((left, right) => left.createdAtMs - right.createdAtMs);
}

function failedJobs(jobsPage: JsonValue): FailedJob[] {
	return asList(asObject(jobsPage)?.jobs).flatMap((entry) => {
		const job = asObject(entry);
		const conclusion = asText(job?.conclusion) ?? "";
		if (!job || HARMLESS_CONCLUSIONS.has(conclusion)) return [];
		const runner = asText(job.runner_name) ?? "";
		const labels = asList(job.labels).flatMap((label) => asText(label) ?? []);
		return [
			{
				id: asNumber(job.id) ?? 0,
				name: asText(job.name) ?? "",
				runner,
				suspect:
					conclusion === "failure" &&
					runner !== "" &&
					asText(job.runner_group_name) !== GITHUB_HOSTED_RUNNER_GROUP &&
					githubHostedOnly(labels),
			},
		];
	});
}

export function stoppedByPreflight(annotations: JsonValue): boolean {
	return asList(annotations).some((entry) => {
		const annotation = asObject(entry);
		return (
			annotation?.annotation_level === "failure" &&
			annotation.title === CAPTURE_TITLE
		);
	});
}

async function refusedForGood(response: Response): Promise<boolean> {
	return (
		response.status < 500 &&
		response.status !== 429 &&
		!/rate limit/iu.test(await response.text())
	);
}

type Evidence = Readonly<{ runner: string; onlyCaptures: boolean }>;

async function captureEvidence(
	run: FailedRun,
	get: CaptureIo["get"],
): Promise<Evidence | undefined> {
	const page = await get(
		`/actions/runs/${run.id}/jobs?filter=latest&per_page=${JOBS_PER_PAGE}`,
	);
	const failed = failedJobs(page);
	const suspects = failed.filter((job) => job.suspect);
	const first = suspects[0];
	if (!first) return undefined;
	const total = asNumber(asObject(page)?.total_count) ?? 0;
	const explained = async (job: FailedJob) =>
		job.suspect
			? stoppedByPreflight(
					await get(`/check-runs/${job.id}/annotations?per_page=100`),
				)
			: RESULT_GATES.has(job.name);
	let onlyCaptures = total <= JOBS_PER_PAGE;
	for (const job of failed) {
		if (!onlyCaptures) break;
		onlyCaptures = await explained(job);
	}
	return { runner: first.runner, onlyCaptures };
}

export function siblingVerdict(
	run: FailedRun,
	siblingPage: JsonValue,
): "free" | "left-for-newer-run" | "held-for-unfinished-run" {
	const others = asList(asObject(siblingPage)?.workflow_runs).flatMap(
		(entry) => {
			const other = asObject(entry);
			const id = asNumber(other?.id);
			return other && id !== undefined && id !== run.id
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

async function listFailedRuns(
	io: CaptureIo,
	sinceMs: number,
): Promise<FailedRun[]> {
	const found = new Map<number, FailedRun>();
	const oldestNeededMs = sinceMs - LONGEST_RUN_SECONDS * 1000;
	for (let page = 1; page <= MAX_FAILED_RUN_PAGES; page += 1) {
		const body = await io.get(
			`/actions/runs?status=failure&per_page=${RUNS_PER_PAGE}&page=${page}`,
		);
		const listed = asList(asObject(body)?.workflow_runs);
		for (const run of failedRuns(body)) found.set(run.id, run);
		const oldestMs = Date.parse(
			asText(asObject(listed.at(-1))?.created_at) ?? "",
		);
		if (listed.length < RUNS_PER_PAGE || oldestMs < oldestNeededMs)
			return [...found.values()];
	}
	io.log(
		`::warning title=hobo-ci-capture-sweep::The newest ${MAX_FAILED_RUN_PAGES * RUNS_PER_PAGE} failed runs do not reach back to the last sweep; an older captured run needs a manual re-run`,
	);
	return [...found.values()];
}

export async function recoverCapturedRuns(
	io: CaptureIo,
	earlier: EarlierSweep | undefined,
): Promise<number> {
	const floorMs = io.nowMs - RECOVERY_LOOKBACK_SECONDS * 1000;
	const carried = earlier
		? await heldBy(earlier, io.get).catch(() => undefined)
		: undefined;
	const sinceMs =
		earlier && carried ? Math.max(floorMs, earlier.sinceMs) : floorMs;
	const found = new Map(
		(await listFailedRuns(io, sinceMs)).map((run) => [run.id, run]),
	);
	const rerunGroups = new Set<string>();
	let captured = 0;
	let reruns = 0;
	let failed = 0;
	for (const id of carried ?? []) {
		if (found.has(id)) continue;
		try {
			const run = await io.get(`/actions/runs/${id}`);
			for (const held of failedRuns({ workflow_runs: [run] }))
				found.set(id, held);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!FINAL_READ_FAILURE.test(message)) failed += 1;
			io.log(`reroute-stranded: held run ${id}: ${message}`);
		}
	}
	const candidates = recoveryCandidates(
		[...found.values()],
		sinceMs,
		new Set(carried),
	);
	const held: number[] = [];
	const settle = async (
		run: FailedRun,
		evidence: Evidence,
	): Promise<CaptureAction> => {
		if (!evidence.onlyCaptures) return "left-for-other-failure";
		if (run.attempt >= io.maxAttempt) return "left-for-attempt-limit";
		const group = `${run.workflowId}@${run.branch}`;
		if (rerunGroups.has(group) && !REPLACED_BY_A_NEWER_RUN.has(run.event))
			return "held-for-unfinished-run";
		const verdict = siblingVerdict(
			run,
			await io.get(
				`/actions/workflows/${run.workflowId}/runs?branch=${encodeURIComponent(run.branch)}&per_page=${SIBLING_RUNS}`,
			),
		);
		if (verdict !== "free") return verdict;
		if (io.dryRun) return "dry-run";
		if (reruns >= io.maxReruns) {
			failed += 1;
			return "left-for-next-sweep";
		}
		reruns += 1;
		const rerun = await io.post(`/actions/runs/${run.id}/rerun`);
		if (!rerun.ok) {
			if (!(await refusedForGood(rerun))) failed += 1;
			return `rerun-answered-${rerun.status}`;
		}
		rerunGroups.add(group);
		return "rerouted";
	};
	for (const run of candidates) {
		const waitedSeconds = Math.max(
			0,
			Math.floor((io.nowMs - run.completedAtMs) / 1000),
		);
		let runner = "";
		try {
			const evidence = await captureEvidence(run, io.get);
			if (!evidence) continue;
			captured += 1;
			runner = evidence.runner;
			const action = await settle(run, evidence);
			const expired =
				action === "held-for-unfinished-run" && run.completedAtMs < floorMs;
			if (action === "held-for-unfinished-run" && !expired) held.push(run.id);
			io.report(
				run,
				runner,
				expired ? "left-for-age-limit" : action,
				waitedSeconds,
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!FINAL_READ_FAILURE.test(message)) failed += 1;
			io.report(run, runner, `errored-${message}`, waitedSeconds);
		}
	}
	io.log(`::notice title=${HELD_RUNS_TITLE}::${JSON.stringify(held)}`);
	io.log(
		`reroute-stranded: ${candidates.length} failed run(s) since the last sweep, ${captured} failed by a captured job${io.dryRun ? " (dry run)" : ""}`,
	);
	return failed;
}
