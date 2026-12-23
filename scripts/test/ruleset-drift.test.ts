import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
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
			{ type: "merge_queue", parameters: { merge_method: "MERGE" } },
		],
	});
	assert.deepEqual(drift(desired, mergeCommits, true), [
		"turn on Require linear history",
		"set the merge queue's merge method to SQUASH (now MERGE)",
		"allow only squash merges (now merge)",
	]);
	assert.deepEqual(drift(mergeCommits, desired, false), [
		"turn off Require linear history",
		"set the merge queue's merge method to MERGE (now SQUASH)",
		"allow only merge merges (now squash)",
		"turn on Allow merge commits in the repository settings",
	]);
	assert.deepEqual(drift(desired, desired, true), []);
	assert.deepEqual(drift(desired, desired, false), [
		"turn on Allow merge commits in the repository settings",
	]);
});
