import assert from "node:assert/strict";
import { it } from "node:test";
import { MAX_REROUTE_ATTEMPT } from "#hobo/ci-core/stranded-sweep";
import {
	failedRun,
	JOBS,
	type SimJob,
	SimulatedGitHub,
} from "./support/captured-runs.ts";

const NOW = Date.parse("2026-12-22T07:22:00Z");
const PATHS = ["aws-emulator.yml", "pricing-ci.yml", "hobo-ci.yml"].map(
	(name) => `.github/workflows/${name}`,
);
const EVENTS = [
	"push",
	"pull_request",
	"schedule",
	"workflow_dispatch",
	"workflow_run",
];
const NEWER_RUN_REPLACES = new Set([
	"pull_request",
	"schedule",
	"workflow_run",
]);
const EXPLAINED: readonly (readonly SimJob[])[] = [
	[],
	[JOBS.passed],
	[JOBS.captured],
	[JOBS.cancelledSibling],
	[JOBS.gate],
];
const GENUINE: readonly (readonly SimJob[])[] = [
	JOBS.failedHosted,
	JOBS.timedOut,
	JOBS.failedOnFleet,
	JOBS.failedUnstopped,
].flatMap((job) => [[job], [job, JOBS.gate]]);

it("re-runs every run failed only by a capture up to the attempt limit, reports every other captured run, and never re-runs a genuine failure", async () => {
	let rerun = 0;
	let reported = 0;
	for (const path of PATHS)
		for (const event of EVENTS)
			for (let attempt = 1; attempt <= MAX_REROUTE_ATTEMPT; attempt += 1)
				for (const other of ["none", "finished", "unfinished"])
					for (const captured of [true, false])
						for (const rest of [...EXPLAINED, ...GENUINE]) {
							const genuine = GENUINE.includes(rest);
							if (!captured && !genuine) continue;
							const github = new SimulatedGitHub();
							const run = failedRun(
								captured ? [JOBS.captured, ...rest] : rest,
								NOW - 120_000,
								{ path, event, attempt },
							);
							github.runs.push(run);
							if (other !== "none")
								github.runs.push({
									...run,
									id: run.id + 100_000,
									attempt: 1,
									status: other === "finished" ? "completed" : "in_progress",
									conclusion: other === "finished" ? "success" : null,
									jobs: [],
								});
							await github.sweep(NOW);
							const free =
								other === "none" ||
								(other === "finished" && !NEWER_RUN_REPLACES.has(event));
							const recovers =
								captured && !genuine && attempt < MAX_REROUTE_ATTEMPT && free;
							const label = JSON.stringify({
								path,
								event,
								attempt,
								other,
								jobs: run.jobs.map((job) => job.name),
							});
							assert.deepEqual(github.reruns, recovers ? [run.id] : [], label);
							const actions = github.reports.map((report) => report.action);
							if (!captured && !run.jobs.includes(JOBS.failedUnstopped))
								assert.deepEqual(actions, [], label);
							else {
								assert.equal(actions.length, 1, label);
								assert.equal(actions[0] === "rerouted", recovers, label);
							}
							if (recovers) rerun += 1;
							else if (captured) reported += 1;
						}
	assert.ok(rerun > 0 && reported > 0);
});

it("finds a captured run whatever the sweeps before and after it did", async () => {
	const outcomes = ["runs", "fails", "cancelled"] as const;
	const slots = 5;
	const spacingMs = 100_000;
	let recovered = 0;
	for (const event of ["push", "pull_request"])
		for (let history = 0; history < outcomes.length ** slots; history += 1)
			for (let completes = 0; completes < slots; completes += 1) {
				const github = new SimulatedGitHub();
				const startMs = NOW - slots * spacingMs;
				let ranAfter = false;
				const plan = Array.from(
					{ length: slots },
					(_, slot) =>
						outcomes[
							Math.floor(history / outcomes.length ** slot) % outcomes.length
						],
				);
				for (const [slot, outcome] of plan.entries()) {
					const atMs = startMs + slot * spacingMs;
					if (slot === completes)
						github.runs.push(
							failedRun([JOBS.captured], atMs - 1000, { event }),
						);
					if (outcome === "cancelled") {
						github.sweeps.push({
							id: github.sweeps.length + 1,
							createdAtMs: atMs,
							conclusion: "cancelled",
						});
						continue;
					}
					github.listingDown = outcome === "fails";
					await github.sweep(atMs);
					if (slot >= completes && outcome === "runs") ranAfter = true;
				}
				github.listingDown = false;
				await github.sweep(NOW + 600_000);
				assert.equal(
					github.reruns.length,
					1,
					`${event} completes before sweep ${completes} of ${plan.join(", ")}`,
				);
				if (ranAfter) recovered += 1;
			}
	assert.ok(recovered > 0);
});

it("re-runs a run captured on every attempt until the limit, then reports it", async () => {
	const github = new SimulatedGitHub();
	const run = failedRun([JOBS.captured], NOW);
	github.runs.push(run);
	for (let round = 1; round <= MAX_REROUTE_ATTEMPT; round += 1) {
		const atMs = NOW + round * 400_000;
		run.status = "completed";
		run.conclusion = "failure";
		run.completedAtMs = atMs - 60_000;
		await github.sweep(atMs);
	}
	assert.equal(github.reruns.length, MAX_REROUTE_ATTEMPT - 1);
	assert.deepEqual(
		github.reports.map(({ attempt, action }) => [attempt, action]),
		[
			[1, "rerouted"],
			[2, "rerouted"],
			[3, "left-for-attempt-limit"],
		],
	);
});

it("replays 2026-12-22: the three captured push runs on main are re-run at 07:22Z", async () => {
	const at = (time: string) => Date.parse(`2026-12-22T${time}Z`);
	const push = (
		id: number,
		workflowId: number,
		name: string,
		created: string,
		completed: string,
		jobs: readonly SimJob[],
		conclusion = "failure",
	) =>
		failedRun(jobs, at(completed), {
			id,
			workflowId,
			path: `.github/workflows/${name}.yml`,
			createdAtMs: at(created),
			conclusion,
		});
	const github = new SimulatedGitHub();
	github.sweeps.push({
		id: 0,
		createdAtMs: at("06:46:53"),
		conclusion: "success",
	});
	const { captured, passed } = JOBS;
	github.runs.push(
		push(50993510428, 447787689, "cloudflare-workerd", "06:46:30", "06:48:57", [
			passed,
			captured,
		]),
		push(
			50994869272,
			447787689,
			"cloudflare-workerd",
			"06:55:02",
			"06:58:00",
			[passed],
			"success",
		),
		push(50994869071, 447787686, "aws-emulator", "06:55:01", "06:55:32", [
			passed,
			captured,
		]),
		push(50994869128, 3, "pricing-ci", "06:55:01", "07:01:38", [
			captured,
			passed,
			captured,
		]),
	);
	await github.sweep(NOW);
	assert.deepEqual(
		[...github.reruns].sort(),
		[50993510428, 50994869071, 50994869128],
	);
});

it("replays 2026-12-22: five captured runs behind an earlier sweep are recovered by automatic sweeps when it recorded no held runs, and by dispatched sweeps when it recorded none held", async () => {
	const at = (time: string) => Date.parse(`2026-12-22T${time}Z`);
	const push = (
		id: number,
		workflowId: number,
		completed: string,
		attempt = 1,
	) =>
		failedRun([JOBS.passed, JOBS.captured], at(completed), {
			id,
			workflowId,
			attempt,
		});
	for (const { held, env } of [
		{ held: {}, env: {} },
		{ held: { held: "[]" }, env: { GITHUB_EVENT_NAME: "workflow_dispatch" } },
	]) {
		const github = new SimulatedGitHub();
		github.runs.push(
			push(50993510428, 1, "06:48:57"),
			push(50994869071, 2, "06:55:32"),
			push(50994869128, 3, "07:01:38"),
			push(51004919382, 3, "08:00:59"),
			push(51006176650, 3, "08:10:23", 2),
		);
		github.sweeps.push({
			id: 0,
			createdAtMs: at("09:12:08"),
			conclusion: "success",
			...held,
		});
		const reruns: number[][] = [];
		for (const time of ["09:40:00", "09:50:00", "10:00:00"]) {
			const before = github.reruns.length;
			await github.sweep(at(time), env);
			reruns.push(github.reruns.slice(before));
			for (const run of github.runs)
				if (run.status === "queued") {
					run.status = "completed";
					run.conclusion = "success";
				}
		}
		assert.deepEqual(reruns, [
			[50993510428, 50994869071, 50994869128],
			[51004919382],
			[51006176650],
		]);
		assert.deepEqual(
			github.reports
				.filter((report) => report.action !== "rerouted")
				.map(({ runId, action }) => [runId, action]),
			[
				[51004919382, "held-for-unfinished-run"],
				[51006176650, "held-for-unfinished-run"],
				[51006176650, "held-for-unfinished-run"],
			],
		);
	}
});
