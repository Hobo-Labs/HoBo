import assert from "node:assert/strict";
import { it } from "node:test";
import { failedRun, JOBS, SimulatedGitHub } from "./support/captured-runs.ts";

const NOW = Date.parse("2026-12-22T07:22:00Z");
const HOUR = 3_600_000;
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

it("keeps a held run in scope across sweeps hours apart until it is re-run, replaced or a day old", async () => {
	const outcomes = ["runs", "fails", "runs twice"] as const;
	const slots = 4;
	const settled = { rerouted: 0, "left-for-newer-run": 0 };
	for (const event of EVENTS)
		for (const gapMs of [HOUR / 12, HOUR + 360_000, 5 * HOUR])
			for (let history = 0; history < outcomes.length ** slots; history += 1)
				for (const replaced of [false, true]) {
					const github = new SimulatedGitHub();
					const other = failedRun([], NOW, {
						event,
						status: "in_progress",
						conclusion: null,
					});
					const run = failedRun([JOBS.captured], NOW - 60_000, { event });
					github.runs.push(other, run);
					const plan = Array.from(
						{ length: slots },
						(_, slot) =>
							outcomes[
								Math.floor(history / outcomes.length ** slot) % outcomes.length
							],
					);
					for (const [slot, outcome] of plan.entries()) {
						const atMs = NOW + slot * gapMs;
						github.listingDown = outcome === "fails";
						await github.sweep(atMs);
						if (outcome === "runs twice") await github.sweep(atMs + 10_000);
					}
					github.listingDown = false;
					other.status = "completed";
					other.conclusion = "success";
					if (replaced)
						github.runs.push(
							failedRun([], NOW, { event, conclusion: "success" }),
						);
					await github.sweep(NOW + slots * gapMs);
					await github.sweep(NOW + (slots + 1) * gapMs);
					const expected =
						replaced && NEWER_RUN_REPLACES.has(event)
							? "left-for-newer-run"
							: "rerouted";
					const label = `${event} ${gapMs} ${plan.join(", ")} ${replaced}`;
					const actions = github.reports.map((report) => report.action);
					const waits = plan.filter((outcome) => outcome !== "fails").length;
					assert.deepEqual(
						actions.slice(0, waits + 1),
						[...Array(waits).fill("held-for-unfinished-run"), expected],
						label,
					);
					assert.equal(
						github.reruns.length,
						expected === "rerouted" ? 1 : 0,
						label,
					);
					settled[expected] += 1;
				}
	assert.ok(settled.rerouted > 0 && settled["left-for-newer-run"] > 0);
});

it("reports a run still held a day after it failed, once, and then lets it go", async () => {
	const github = new SimulatedGitHub();
	github.runs.push(
		failedRun([], NOW, { status: "in_progress", conclusion: null }),
		failedRun([JOBS.captured], NOW - 60_000),
	);
	for (const hours of [0, 12, 23, 25, 26])
		await github.sweep(NOW + hours * HOUR);
	assert.deepEqual(
		github.reports.map((report) => report.action),
		[...Array(3).fill("held-for-unfinished-run"), "left-for-age-limit"],
	);
	assert.deepEqual(github.reruns, []);
});
