import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MAX_REROUTES_PER_SWEEP } from "#hobo/ci-core/stranded-sweep";
import { bindingMessage } from "../../.github/actions/ci-runner-preflight/runner-binding.mts";
import {
	earlierSweep,
	failedRuns,
	MAX_FAILED_RUN_PAGES,
	RESULT_GATES,
	RUNS_PER_PAGE,
} from "../ci/capture-recovery.mts";
import { workflowJobs } from "../ci/label-capture.mts";
import {
	SKIPPED_REQUEST_RUN_TITLE,
	SWEEP_WINDOW_SECONDS,
} from "../ci/reroute-stranded.mts";
import { failedRun, JOBS, SimulatedGitHub } from "./support/captured-runs.ts";

const WORKFLOWS = join(import.meta.dirname, "../../.github/workflows");
const NOW = Date.parse("2026-12-22T07:22:00Z");

const RECORDS_RESULTS_WITHOUT_GATING: ReadonlySet<string> = new Set([
	"Promote OCI images, signed git tag + GitHub Release (main train)",
	"GitHub Release (independent train tag)",
]);

describe("the jobs that only repeat another job's failure", () => {
	it("classifies every job whose steps read another job's result", () => {
		const readers = readdirSync(WORKFLOWS)
			.filter((name) => name.endsWith(".yml"))
			.flatMap((name) => {
				const text = readFileSync(join(WORKFLOWS, name), "utf8");
				return workflowJobs(name, text).flatMap((job) => {
					const start = text.search(new RegExp(`^ {2}${job.id}:$`, "mu"));
					const rest = text.slice(start + 1);
					const end = rest.search(/^ {2}[\w-]+:$/mu);
					const body = end === -1 ? rest : rest.slice(0, end);
					const steps = body.search(/^ {4}steps:$/mu);
					return steps !== -1 &&
						/needs\.[\w-]+\.result/u.test(body.slice(steps))
						? [job.name]
						: [];
				});
			});
		assert.deepEqual(
			readers.sort(),
			[...RESULT_GATES, ...RECORDS_RESULTS_WITHOUT_GATING].sort(),
		);
	});
});

describe("what the preflight tells a captured job", () => {
	const binding = {
		kind: "misbound",
		runner: "hobo-local-1",
		job: "a job",
		labels: ["ubuntu-24.04"],
	} as const;

	it("promises a merge-group run no re-run, which the sweep never makes", async () => {
		assert.match(
			bindingMessage(binding, "merge_group") ?? "",
			/Nothing re-runs a merge-group run/u,
		);
		const github = new SimulatedGitHub();
		github.runs.push(
			failedRun([JOBS.captured], NOW - 60_000, { event: "merge_group" }),
		);
		await github.sweep(NOW);
		assert.deepEqual(github.reruns, []);
	});

	it("tells every other run when it is re-run and where it is reported otherwise", () => {
		for (const event of ["push", "pull_request", "schedule", undefined])
			assert.match(
				bindingMessage(binding, event) ?? "",
				/CI queue recovery job re-runs it when captures are its only failures, or reports there why it did not/u,
			);
	});
});

describe("reading failed runs inside the shared REST budget", () => {
	const page = (...runs: readonly object[]) => ({
		workflow_runs: runs.map((run) => ({
			conclusion: "success",
			created_at: new Date(NOW).toISOString(),
			...run,
		})),
	});

	it("starts one window before the newest window a sweep succeeded in, ignoring skipped requests", () => {
		const windowMs = SWEEP_WINDOW_SECONDS * 1000;
		const swept = (...runs: readonly object[]) =>
			earlierSweep(
				page(...runs),
				SWEEP_WINDOW_SECONDS,
				SKIPPED_REQUEST_RUN_TITLE,
			);
		assert.deepEqual(swept({ id: 5 }, { id: 4 }), {
			id: 4,
			sinceMs: Math.floor(NOW / windowMs) * windowMs - windowMs,
		});
		assert.equal(
			swept(
				{ id: 5 },
				{ id: 4, created_at: new Date(NOW - windowMs).toISOString() },
			)?.id,
			5,
		);
		assert.equal(
			swept({ id: 5, display_title: SKIPPED_REQUEST_RUN_TITLE }),
			undefined,
		);
		assert.equal(swept({ id: 5, conclusion: "failure" }), undefined);
		assert.equal(swept(), undefined);
	});

	it("reads the jobs of a genuine failure in at most three windows, not on every sweep", async () => {
		for (const event of ["pull_request", "push"]) {
			const github = new SimulatedGitHub();
			const run = failedRun([JOBS.failedHosted], NOW - 60_000, { event });
			github.runs.push(run);
			const jobsReads = async (atMs: number) => {
				github.paths.length = 0;
				await github.sweep(atMs);
				return github.paths.filter((path) => path.includes(`/${run.id}/jobs`))
					.length;
			};
			const windowMs = SWEEP_WINDOW_SECONDS * 1000;
			assert.equal(await jobsReads(NOW), 1);
			assert.equal(await jobsReads(NOW + windowMs), 1);
			assert.equal(await jobsReads(NOW + 2 * windowMs), 1);
			assert.equal(await jobsReads(NOW + 3 * windowMs), 0);
		}
	});

	it("adds two reads to a sweep, and three for each run it still holds or four once the listing no longer reaches it", async () => {
		const HOUR = 3_600_000;
		const reads = async (heldRuns: number, newerFailures: number) => {
			const github = new SimulatedGitHub();
			for (let index = 0; index < heldRuns; index += 1) {
				const workflowId = 100 + index;
				github.runs.push(
					failedRun([], NOW, {
						workflowId,
						status: "in_progress",
						conclusion: null,
					}),
					failedRun([JOBS.captured], NOW - 60_000, { workflowId }),
				);
			}
			await github.sweep(NOW);
			for (let index = 0; index < newerFailures; index += 1)
				github.runs.push(failedRun([], NOW + HOUR, { event: "merge_group" }));
			await github.sweep(NOW + 5 * HOUR);
			github.paths.length = 0;
			await github.sweep(NOW + 6 * HOUR);
			assert.equal(github.reports.length, 3 * heldRuns);
			return github.paths
				.filter((path) => !path.includes("merge-queue-reaper.yml"))
				.map((path) => path.replace(/\?.*/u, ""));
		};
		const none = await reads(0, 0);
		assert.deepEqual(none, [
			"/actions/runs/2/jobs",
			"/check-runs/2/annotations",
			"/actions/runs",
		]);
		assert.equal((await reads(3, 0)).length, none.length + 3 * 3);
		assert.equal((await reads(3, RUNS_PER_PAGE)).length, none.length + 3 * 4);
	});

	it("never reads the jobs of a merge-group run", async () => {
		const github = new SimulatedGitHub();
		github.runs.push(
			failedRun([JOBS.captured], NOW - 60_000, { event: "merge_group" }),
		);
		await github.sweep(NOW);
		assert.ok(!github.paths.some((path) => path.includes("/jobs")));
	});

	it("stops listing at the page bound", async () => {
		const github = new SimulatedGitHub();
		for (let index = 0; index < 5 * RUNS_PER_PAGE; index += 1)
			github.runs.push(
				failedRun([], NOW - 60_000 - index, { event: "merge_group" }),
			);
		await github.sweep(NOW);
		assert.equal(
			github.paths.filter((path) => path.includes("status=failure")).length,
			MAX_FAILED_RUN_PAGES,
		);
	});

	it("fails the sweep when captures exceed its re-run bound, so the next one looks again", async () => {
		const github = new SimulatedGitHub();
		for (let index = 0; index <= MAX_REROUTES_PER_SWEEP; index += 1)
			github.runs.push(
				failedRun([JOBS.captured], NOW - 60_000, {
					event: "pull_request",
					branch: `branch-${index}`,
				}),
			);
		assert.equal(await github.sweep(NOW), 1);
		assert.equal(github.reruns.length, MAX_REROUTES_PER_SWEEP);
		assert.equal(await github.sweep(NOW + 60_000), 0);
		assert.equal(github.reruns.length, MAX_REROUTES_PER_SWEEP + 1);
	});

	it("re-runs two captured pushes of one workflow one after the other, so neither displaces the other", async () => {
		const github = new SimulatedGitHub();
		const first = failedRun([JOBS.captured], NOW - 120_000);
		const second = failedRun([JOBS.captured], NOW - 60_000);
		github.runs.push(first, second);
		await github.sweep(NOW);
		assert.deepEqual(github.reruns, [first.id]);
		first.status = "completed";
		first.conclusion = "success";
		await github.sweep(NOW + 1_200_000);
		assert.deepEqual(github.reruns, [first.id, second.id]);
	});

	it("reads only runs that completed as failed", () => {
		const run = {
			id: 1,
			workflow_id: 2,
			path: "a.yml",
			event: "push",
			status: "completed",
			conclusion: "failure",
			updated_at: new Date(NOW).toISOString(),
		};
		assert.equal(failedRuns(page(run)).length, 1);
		for (const change of [
			{ conclusion: "cancelled" },
			{ status: "in_progress", conclusion: null },
			{ updated_at: "soon" },
		])
			assert.deepEqual(failedRuns(page({ ...run, ...change })), []);
		assert.deepEqual(failedRuns(undefined), []);
	});
});
