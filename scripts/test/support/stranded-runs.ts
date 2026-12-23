import { main } from "../../ci/reroute-stranded.mts";

export type StrandedJob = Readonly<{
	labels: readonly string[];
	runner?: Readonly<{ name: string; group: string }>;
}>;

export type StrandedRun = {
	id: number;
	path: string;
	event: string;
	branch: string;
	headRepositoryId: number;
	attempt: number;
	status: string;
	conclusion: string | null;
	createdAtMs: number;
	updatedAtMs: number;
	cancelledBy: string;
	jobs: readonly StrandedJob[];
};

type Sweep = {
	id: number;
	createdAtMs: number;
	conclusion: string;
	held?: string;
};

const iso = (ms: number) => new Date(ms).toISOString();
const REPOSITORY = "https://api.github.com/repos/Hobo-Labs/HoBo";
const JOBS_PER_RUN = 100;

export class CancellingGitHub {
	readonly runs: StrandedRun[] = [];
	readonly posts: string[] = [];
	readonly reads: string[] = [];
	readonly actions: string[] = [];
	readonly refusals: number[] = [];
	readonly warnings: string[] = [];
	readonly #sweeps: Sweep[] = [];
	config: string | undefined;
	settles: "cancel" | "force-cancel" | "never" = "cancel";
	onPost: ((path: string) => void) | undefined;
	onRead: ((path: string) => void) | undefined;
	nowMs: number;

	constructor(config: string, nowMs: number) {
		this.config = config;
		this.nowMs = nowMs;
	}

	add(overrides: Partial<StrandedRun> = {}): StrandedRun {
		const run: StrandedRun = {
			id: 1_000 + this.runs.length,
			path: ".github/workflows/hobo-ci.yml",
			event: "push",
			branch: `branch-${this.runs.length}`,
			headRepositoryId: 1,
			attempt: 1,
			status: "in_progress",
			conclusion: null,
			createdAtMs: this.nowMs - 400_000,
			updatedAtMs: this.nowMs,
			cancelledBy: "",
			jobs: [{ labels: ["hobo-arc"] }],
			...overrides,
		};
		this.runs.push(run);
		return run;
	}

	cancel(run: StrandedRun, by = "github-actions[bot]"): void {
		run.status = "completed";
		run.conclusion = "cancelled";
		run.updatedAtMs = this.nowMs;
		run.cancelledBy = by;
	}

	#view(run: StrandedRun) {
		return {
			id: run.id,
			workflow_id: 7,
			path: run.path,
			name: run.path,
			event: run.event,
			head_branch: run.branch,
			head_repository: { id: run.headRepositoryId },
			run_attempt: run.attempt,
			status: run.status,
			conclusion: run.conclusion,
			created_at: iso(run.createdAtMs),
			run_started_at: iso(run.createdAtMs),
			updated_at: iso(run.updatedAtMs),
		};
	}

	#jobs(run: StrandedRun) {
		return run.jobs.map((job, index) => {
			const cancelled = run.conclusion === "cancelled";
			return {
				id: run.id * JOBS_PER_RUN + index,
				run_id: run.id,
				name: `job ${index}`,
				labels: job.labels,
				created_at: iso(run.createdAtMs),
				started_at: iso(run.createdAtMs),
				status: cancelled ? "completed" : job.runner ? "in_progress" : "queued",
				conclusion: cancelled ? "cancelled" : null,
				completed_at: cancelled ? iso(run.updatedAtMs) : null,
				runner_name: job.runner?.name ?? "",
				runner_group_name: job.runner?.group ?? "",
			};
		});
	}

	#read(path: string): Response {
		const { pathname, searchParams } = new URL(path, "https://sim");
		const status = searchParams.get("status");
		const page = Number(searchParams.get("page") ?? "1");
		const size = Number(searchParams.get("per_page") ?? "30");
		const created = Date.parse(
			searchParams.get("created")?.replace(/^>=/u, "") ?? "",
		);
		const branch = searchParams.get("branch");
		const event = searchParams.get("event");
		const workflow = /^\/actions\/workflows\/([^/]+)\/runs$/u.exec(pathname);
		if (workflow?.[1] === "merge-queue-reaper.yml")
			return Response.json({
				workflow_runs: this.#sweeps
					.filter((sweep) => !status || sweep.conclusion === status)
					.map((sweep) => ({
						id: sweep.id,
						created_at: iso(sweep.createdAtMs),
						conclusion: sweep.conclusion || null,
					}))
					.reverse(),
			});
		if (workflow || pathname === "/actions/runs")
			return Response.json({
				workflow_runs: this.runs
					.filter(
						(run) =>
							(!workflow || run.path.endsWith(`/${workflow[1]}`)) &&
							(!status || run.status === status || run.conclusion === status) &&
							(!branch || run.branch === branch) &&
							(!event || run.event === event) &&
							(Number.isNaN(created) || run.createdAtMs >= created),
					)
					.sort((left, right) => right.id - left.id)
					.slice((page - 1) * size, page * size)
					.map((run) => this.#view(run)),
			});
		const id = Number(/\/(\d+)(?:\/\w+)?$/u.exec(pathname)?.[1]);
		const sweep = this.#sweeps.find((found) => found.id === id);
		if (pathname.endsWith("/annotations")) {
			if (sweep?.held !== undefined)
				return Response.json([
					{ title: "hobo-ci-held-runs", message: sweep.held },
				]);
			const run = this.runs.find(
				(found) => found.id === Math.floor(id / JOBS_PER_RUN),
			);
			return Response.json(
				run?.cancelledBy
					? [
							{
								annotation_level: "failure",
								message: `The run was canceled by @${run.cancelledBy}.`,
							},
						]
					: [],
			);
		}
		if (sweep)
			return Response.json({
				jobs: [{ id: sweep.id, conclusion: sweep.conclusion }],
			});
		const run = this.runs.find((found) => found.id === id);
		if (!run) return new Response(null, { status: 404 });
		return Response.json(
			pathname.endsWith("/jobs")
				? { total_count: run.jobs.length, jobs: this.#jobs(run) }
				: this.#view(run),
		);
	}

	#write(path: string): Response {
		this.posts.push(path);
		this.onPost?.(path);
		const [, id, verb] = /^\/actions\/runs\/(\d+)\/([\w-]+)$/u.exec(path) ?? [];
		const run = this.runs.find((found) => found.id === Number(id));
		if (!run) return new Response(null, { status: 404 });
		if (verb !== "rerun") {
			if (run.status === "completed")
				return new Response(null, { status: 409 });
			if (verb === this.settles) this.cancel(run);
			return new Response(null, { status: 202 });
		}
		const refusal = this.refusals.shift();
		if (refusal !== undefined) return new Response("no", { status: refusal });
		if (run.status !== "completed")
			return new Response("already running", { status: 403 });
		run.attempt += 1;
		run.status = "queued";
		run.conclusion = null;
		run.createdAtMs = this.nowMs;
		return new Response(null, { status: 201 });
	}

	readonly fetch: typeof fetch = async (url, init) => {
		const path = String(url).replace(REPOSITORY, "");
		if (init?.method === "POST") return this.#write(path);
		this.reads.push(path);
		this.onRead?.(path);
		return this.#read(path);
	};

	get reruns(): number[] {
		return this.posts.flatMap((path) => {
			const id = /^\/actions\/runs\/(\d+)\/rerun$/u.exec(path)?.[1];
			return id ? [Number(id)] : [];
		});
	}

	async sweep(env: Readonly<Record<string, string>> = {}): Promise<number> {
		const own: Sweep = {
			id: this.#sweeps.length + 1,
			createdAtMs: this.nowMs,
			conclusion: "",
		};
		this.#sweeps.push(own);
		this.actions.length = 0;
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
				fetch: this.fetch,
				now: () => this.nowMs,
				sleep: async (seconds) => {
					this.nowMs += seconds * 1000;
				},
				log: (line) => {
					const found = /^::warning title=hobo-ci-reroute::(.*)$/u.exec(line);
					if (found?.[1]) {
						const { runId, why, action } = JSON.parse(found[1]);
						this.actions.push(`${runId} ${why} ${action}`);
					}
					if (line.startsWith("::warning title=hobo-ci-reroute-sweep::"))
						this.warnings.push(line);
					const held = /^::notice title=hobo-ci-held-runs::(.*)$/u.exec(line);
					if (held?.[1]) own.held = held[1];
				},
				config: this.config,
			},
		);
		own.conclusion = code === 0 ? "success" : "failure";
		return code;
	}
}
