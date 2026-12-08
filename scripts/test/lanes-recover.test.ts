import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
	type BucketLaneResult,
	planLaneRecovery,
} from "../ci/lanes-recover.mts";

const buckets = [{ name: "lanes-1" }, { name: "lanes-2" }, { name: "lanes-3" }];

describe("lane recovery plan", () => {
	it("retries only buckets that never reported results", () => {
		const plan = planLaneRecovery(
			buckets,
			new Map([
				["lanes-1", [{ id: "a", status: "passed" }]],
				["lanes-3", [{ id: "b", status: "not-needed" }]],
			]),
		);
		assert.deepEqual(
			plan.retry.map((b) => b.name),
			["lanes-2"],
		);
		assert.equal(plan.recoverable, true);
	});

	it("refuses recovery when a bucket reported a failed lane", () => {
		const plan = planLaneRecovery(
			buckets,
			new Map([["lanes-1", [{ id: "a", status: "failed" }]]]),
		);
		assert.deepEqual(plan.failed, ["lanes-1"]);
		assert.equal(plan.recoverable, false);
	});

	it("has nothing to recover when every bucket reported", () => {
		const all = new Map<string, readonly BucketLaneResult[]>(
			buckets.map((b) => [b.name, [{ id: b.name, status: "passed" }]]),
		);
		const plan = planLaneRecovery(buckets, all);
		assert.equal(plan.retry.length, 0);
		assert.equal(plan.recoverable, false);
	});
});
