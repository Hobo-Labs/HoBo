import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { mergeQueueTimeoutMinutes } from "../ci/ci-lanes.mts";
import { queueTimeoutVerdict } from "../ci/merge-deadline-health.mts";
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
