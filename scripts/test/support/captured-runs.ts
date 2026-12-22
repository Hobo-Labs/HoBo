import { CAPTURE_TITLE } from "../../../.github/actions/ci-runner-preflight/runner-binding.mts";
import { main } from "../../ci/reroute-stranded.mts";

export type SimJob = Readonly<{
	name: string;
	conclusion: string;
	labels: readonly string[];
	runner: string;
	group: string;
	stopped: boolean;
}>;

export type SimRun = {
	id: number;
	workflowId: number;
	path: string;
	event: string;
	branch: string;
	attempt: number;
	status: string;
	conclusion: string | null;
	createdAtMs: number;
	completedAtMs: number;
	jobs: readonly SimJob[];
};

export type SimSweep = {
	id: number;
	createdAtMs: number;
	conclusion: string;
	held?: string;
};

export type SimReport = Readonly<{
	runId: number;
	attempt: number;
	action: string;
}>;

const hosted = (name: string, conclusion: string): SimJob => ({
	name,
	conclusion,
	labels: ["ubuntu-24.04"],
	runner: "GitHub Actions 1",
	group: "GitHub Actions",
	stopped: false,
});
const boxed = (
	name: string,
	conclusion: string,
	label: string,
	stopped: boolean,
): SimJob => ({
	name,
	conclusion,
	labels: [label],
	runner: "hobo-local-1797922300",
	group: "Default",
	stopped,
});

export const JOBS = {
	captured: boxed("captured", "failure", "ubuntu-24.04", true),
	passed: hosted("passed", "success"),
	cancelledSibling: hosted("cancelled sibling", "cancelled"),
	gate: hosted("PR impact gate", "failure"),
	failedHosted: hosted("failed", "failure"),
	timedOut: hosted("timed out", "timed_out"),
	failedOnFleet: boxed("failed on the fleet", "failure", "hobo", false),
	failedUnstopped: boxed("ran captured", "failure", "ubuntu-24.04", false),
} as const;

const iso = (ms: number) => new Date(ms).toISOString();

export class SimulatedGitHub {
	readonly runs: SimRun[] = [];
	readonly sweeps: SimSweep[] = [];
	readonly reports: SimReport[] = [];
	readonly reruns: number[] = [];
	readonly paths: string[] = [];
	listingDown = false;

	#runView(run: SimRun) {
		return {
			id: run.id,
			workflow_id: run.workflowId,
			path: run.path,
			name: run.path,
			event: run.event,
			head_branch: run.branch,
			run_attempt: run.attempt,
			status: run.status,
			conclusion: run.conclusion,
			created_at: iso(run.createdAtMs),
			run_started_at: iso(run.createdAtMs),
			updated_at: iso(run.completedAtMs),
		};
	}

	#read(path: string): Response {
		const { pathname, searchParams } = new URL(path, "https://sim");
		if (pathname === "/actions/workflows/merge-queue-reaper.yml/runs")
			return Response.json({
				workflow_runs: this.sweeps
					.filter(
						(sweep) =>
							searchParams.get("status") === null ||
							sweep.conclusion === searchParams.get("status"),
					)
					.map((sweep) => ({
						id: sweep.id,
						created_at: iso(sweep.createdAtMs),
						conclusion: sweep.conclusion || null,
					}))
					.reverse(),
			});
		if (pathname === "/actions/runs") {
			if (this.listingDown) return new Response(null, { status: 404 });
			const status = searchParams.get("status");
			const listed = this.runs
				.filter((run) => run.status === status || run.conclusion === status)
				.sort((left, right) => right.createdAtMs - left.createdAtMs);
			const size = Number(searchParams.get("per_page"));
			const page = Number(searchParams.get("page") ?? "1");
			return Response.json({
				workflow_runs: listed
					.slice((page - 1) * size, page * size)
					.map((run) => this.#runView(run)),
			});
		}
		const siblings = /^\/actions\/workflows\/(\d+)\/runs$/u.exec(pathname);
		if (siblings)
			return Response.json({
				workflow_runs: this.runs
					.filter(
						(run) =>
							run.workflowId === Number(siblings[1]) &&
							run.branch === searchParams.get("branch"),
					)
					.map((run) => this.#runView(run)),
			});
		const single = /^\/actions\/runs\/(\d+)$/u.exec(pathname);
		if (single) {
			const run = this.runs.find((found) => found.id === Number(single[1]));
			return run
				? Response.json(this.#runView(run))
				: new Response(null, { status: 404 });
		}
		const jobs = /^\/actions\/runs\/(\d+)\/jobs$/u.exec(pathname);
		const sweep = this.sweeps.find((found) => found.id === Number(jobs?.[1]));
		if (sweep)
			return Response.json({
				total_count: 1,
				jobs: [{ id: sweep.id, conclusion: sweep.conclusion }],
			});
		if (jobs) {
			const run = this.runs.find((found) => found.id === Number(jobs[1]));
			return Response.json({
				total_count: run?.jobs.length ?? 0,
				jobs: run?.jobs.map((job, index) => ({
					id: run.id * 100 + index,
					run_id: run.id,
					name: job.name,
					status: "completed",
					conclusion: job.conclusion,
					labels: job.labels,
					runner_name: job.runner,
					runner_group_name: job.group,
					created_at: iso(run.createdAtMs),
					started_at: iso(run.createdAtMs),
					completed_at: iso(run.completedAtMs),
				})),
			});
		}
		const annotations = /^\/check-runs\/(\d+)\/annotations$/u.exec(pathname);
		if (annotations) {
			const id = Number(annotations[1]);
			const held = this.sweeps.find((found) => found.id === id)?.held;
			if (held !== undefined)
				return Response.json([
					{
						annotation_level: "notice",
						title: "hobo-ci-held-runs",
						message: held,
					},
				]);
			const job = this.runs.find((run) => run.id === Math.floor(id / 100))
				?.jobs[id % 100];
			const exit = {
				annotation_level: "failure",
				title: "",
				message: "Process completed with exit code 1.",
			};
			return Response.json(
				job?.stopped
					? [exit, { ...exit, title: CAPTURE_TITLE, message: "stopped" }]
					: [exit],
			);
		}
		return Response.json({ workflow_runs: [], jobs: [] });
	}

	async sweep(
		nowMs: number,
		env: Readonly<Record<string, string>> = {},
	): Promise<number> {
		const own: SimSweep = {
			id: this.sweeps.length + 1,
			createdAtMs: nowMs,
			conclusion: "",
		};
		if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") this.sweeps.push(own);
		const code = await main(
			{
				GITHUB_TOKEN: "token",
				GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
				GITHUB_EVENT_NAME: "workflow_run",
				GITHUB_RUN_ID: String(own.id),
				REROUTE_STRANDED_DRY_RUN: "false",
				REROUTE_STRANDED_GATE_WORKFLOW: "merge-queue-reaper.yml",
				...env,
			},
			{
				fetch: async (url, init) => {
					const path = String(url).replace(
						"https://api.github.com/repos/Hobo-Labs/HoBo",
						"",
					);
					this.paths.push(path);
					if (init?.method !== "POST") return this.#read(path);
					const id = Number(/^\/actions\/runs\/(\d+)\/rerun$/u.exec(path)?.[1]);
					const run = this.runs.find((found) => found.id === id);
					if (run?.status !== "completed")
						return new Response("not completed", { status: 403 });
					this.reruns.push(id);
					run.attempt += 1;
					run.status = "queued";
					run.conclusion = null;
					return new Response(null, { status: 201 });
				},
				now: () => nowMs,
				sleep: async () => {},
				log: (line) => {
					const found = /^::warning title=hobo-ci-reroute::(.*)$/u.exec(line);
					if (found?.[1]) this.reports.push(JSON.parse(found[1]));
					const held = /^::notice title=hobo-ci-held-runs::(.*)$/u.exec(line);
					if (held?.[1]) own.held = held[1];
				},
				config: undefined,
			},
		).catch(() => 1);
		own.conclusion = code === 0 ? "success" : "failure";
		return code;
	}
}

let nextId = 1000;
export function failedRun(
	jobs: readonly SimJob[],
	completedAtMs: number,
	overrides: Partial<SimRun> = {},
): SimRun {
	nextId += 1;
	return {
		id: nextId,
		workflowId: 7,
		path: ".github/workflows/aws-emulator.yml",
		event: "push",
		branch: "main",
		attempt: 1,
		status: "completed",
		conclusion: "failure",
		createdAtMs: completedAtMs - 60_000,
		completedAtMs,
		jobs,
		...overrides,
	};
}
