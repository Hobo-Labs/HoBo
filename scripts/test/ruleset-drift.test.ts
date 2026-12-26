import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { mergeQueueTimeoutMinutes } from "../ci/ci-lanes.mts";
import {
	LANE_FORECAST_TITLE,
	laneForecastMessage,
} from "../ci/lane-forecast.mts";
import {
	laneTimesVerdict,
	queueTimeoutVerdict,
	readLaneForecasts,
} from "../ci/merge-deadline-health.mts";
import { laneForecast } from "../ci/validation-pool.mts";
import { allowedMethod } from "../dev/land-stacks.mts";
import { drift, landing } from "../dev/ruleset-drift.mts";

const committed = JSON.parse(
	readFileSync(".github/rulesets/main.json", "utf8"),
);
const desired = landing(committed);

it("keeps main squash-only with linear history", () => {
	assert.deepEqual(desired, {
		linearHistory: true,
		allowedMergeMethods: ["squash"],
		queueMergeMethod: "SQUASH",
		queueTimeoutMinutes: mergeQueueTimeoutMinutes(),
	});
	assert.equal(allowedMethod(true, JSON.stringify(committed.rules)), "squash");
});

it("names each setting that differs from the committed ruleset", () => {
	const mergeCommits = landing({
		rules: [
			{
				type: "pull_request",
				parameters: { allowed_merge_methods: ["merge"] },
			},
			{
				type: "merge_queue",
				parameters: {
					merge_method: "MERGE",
					check_response_timeout_minutes: 60,
				},
			},
		],
	});
	assert.deepEqual(drift(desired, mergeCommits, true), [
		"turn on Require linear history",
		"set the merge queue's merge method to SQUASH (now MERGE)",
		"set the merge queue's check timeout to 45 minutes (now 60)",
		"allow only squash merges (now merge)",
	]);
	assert.deepEqual(drift(mergeCommits, desired, false), [
		"turn off Require linear history",
		"set the merge queue's merge method to MERGE (now SQUASH)",
		"set the merge queue's check timeout to 60 minutes (now 45)",
		"allow only merge merges (now squash)",
		"turn on Allow merge commits in the repository settings",
	]);
	assert.deepEqual(drift(desired, desired, true), []);
	assert.deepEqual(drift(desired, desired, false), [
		"turn on Allow merge commits in the repository settings",
	]);
});

it("raises a live queue timeout that differs from the recorded one", () => {
	const recorded = mergeQueueTimeoutMinutes();
	const rules = (...minutes: number[]) =>
		minutes.map((check_response_timeout_minutes) => ({
			type: "merge_queue",
			parameters: { check_response_timeout_minutes },
		}));
	const state = (live: Parameters<typeof queueTimeoutVerdict>[0]) =>
		queueTimeoutVerdict(live, recorded).state;
	assert.equal(state(rules(recorded)), "clear");
	assert.equal(state(rules(recorded + 15)), "breach");
	assert.equal(state(rules(recorded, recorded - 15)), "breach");
	assert.equal(state([{ type: "pull_request" }]), "unknown");
	assert.equal(state(undefined), "unknown");
});

it("raises lane times that outgrew the recorded ones, from the notices merge groups leave", async () => {
	const pair = ["workspace-tests:0/8", "workspace-tests:7/8"];
	const recorded = [
		laneForecast(pair, true, 436),
		laneForecast(pair, false, 271),
		laneForecast(["pr-affected"], true, 563),
	];
	const outgrown = laneForecast(pair, false, 436);
	const read = (jobs: readonly (typeof outgrown | undefined)[]) => {
		const requests: string[] = [];
		const github = async (path: string) => {
			requests.push(path);
			if (path.includes("/workflows/"))
				return { workflow_runs: [{ id: 1 }, { id: 2 }, { id: 3 }] };
			if (path.includes("/jobs"))
				return {
					jobs: jobs.map((_, id) => ({
						id,
						name: `Validate group ${id}`,
						conclusion: "success",
						html_url: `job-${id}`,
					})),
				};
			const entry = jobs[Number(/check-runs\/(\d+)\//u.exec(path)?.[1])];
			return entry
				? [
						{
							title: LANE_FORECAST_TITLE,
							message: laneForecastMessage(entry),
						},
					]
				: [];
		};
		return { http: { github }, requests };
	};
	const verdict = async (jobs: readonly (typeof outgrown | undefined)[]) =>
		laneTimesVerdict(await readLaneForecasts(read(jobs).http, "o/r"));
	assert.equal((await verdict(recorded)).state, "clear");
	const drifted = await verdict([...recorded, outgrown]);
	assert.equal(drifted.state, "breach");
	assert.match(
		drifted.evidence.join("\n"),
		/forecast 271 s, took 436 s \(job-3\)/u,
	);
	assert.equal((await verdict([undefined])).state, "unknown");
	const bounded = read(recorded);
	await readLaneForecasts(bounded.http, "o/r");
	assert.equal(bounded.requests.length, 1 + 2 * (1 + recorded.length));
});
