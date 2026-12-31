import assert from "node:assert/strict";
import { test } from "node:test";

import { planCollect, testTaskHashes } from "../ci/turbo-test-cache.mts";

const DAY_MS = 24 * 60 * 60 * 1000;

test("test task hashes come from test and test:* tasks only", () => {
	const summary = JSON.stringify({
		tasks: [
			{ task: "build", hash: "b1" },
			{ task: "test", hash: "t1" },
			{ task: "test:unit", hash: "t2" },
			{ task: "testing", hash: "x1" },
			{ task: "test", hash: "" },
		],
	});
	assert.deepEqual(testTaskHashes(summary), ["t1", "t2"]);
});

test("an unreadable summary yields no hashes", () => {
	assert.deepEqual(testTaskHashes("{"), []);
	assert.deepEqual(testTaskHashes(JSON.stringify({ tasks: "no" })), []);
});

test("collect copies new test entries and leaves build entries behind", () => {
	const plan = planCollect({
		cacheFiles: ["t1.tar.zst", "t1-meta.json", "b1.tar.zst", "t2.tar.zst"],
		testCacheFiles: [{ name: "t2.tar.zst", mtimeMs: 0 }],
		testHashes: new Set(["t1", "t2"]),
		nowMs: 30 * DAY_MS,
		keepDays: 7,
	});
	assert.deepEqual(plan.copy, ["t1.tar.zst", "t1-meta.json"]);
	assert.deepEqual(plan.expire, []);
});

test("collect expires saved entries no run has used within the window", () => {
	const plan = planCollect({
		cacheFiles: [],
		testCacheFiles: [
			{ name: "old.tar.zst", mtimeMs: 0 },
			{ name: "fresh.tar.zst", mtimeMs: 29 * DAY_MS },
		],
		testHashes: new Set(),
		nowMs: 30 * DAY_MS,
		keepDays: 7,
	});
	assert.deepEqual(plan.copy, []);
	assert.deepEqual(plan.expire, ["old.tar.zst"]);
});
