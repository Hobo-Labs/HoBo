import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { asObject } from "../ci/attestation.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

const workflow = workflowDocument(
	readFileSync(
		new URL("../../.github/workflows/hobo-ci.yml", import.meta.url),
		"utf8",
	),
);

describe("HoBo CI Fabric concurrency", () => {
	it("queues main pushes and cancels stale PR or merge-group runs for the same ref", () => {
		assert.deepEqual(asObject(workflow.concurrency), {
			group:
				"${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}",
			"cancel-in-progress":
				"${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' }}",
		});
	});

	it("gives merge groups 40 minutes and keeps the separate PR validation budget", () => {
		const validate = asObject(asObject(workflow.jobs)?.validate);
		assert.equal(
			validate?.["timeout-minutes"],
			"${{ github.event_name == 'merge_group' && 40 || github.event_name == 'pull_request' && 90 || 40 }}",
		);
	});

	it("uses workflow-level concurrency for the validation and reporting jobs", () => {
		const jobs = asObject(workflow.jobs);
		assert.ok(jobs?.validate);
		assert.ok(jobs["required-checks"]);
		assert.ok(!jobs["pr-sidecar"]);
		for (const [id, job] of Object.entries(jobs)) {
			assert.equal(asObject(job)?.concurrency, undefined, id);
		}
	});
});
