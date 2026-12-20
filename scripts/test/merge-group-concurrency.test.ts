import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeGroupConcurrencyFindings } from "../checks/lint-actions.ts";

const workflow = (on: string, concurrency: string) =>
	`name: CI\non: ${on}\nconcurrency:\n${concurrency}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n`;

describe("merge-group concurrency", () => {
	it("refuses cancel-in-progress on a group two queue entries can share", () => {
		assert.deepEqual(
			mergeGroupConcurrencyFindings(
				"ci.yml",
				workflow(
					"[pull_request, merge_group]",
					"  group: ci-${{ github.workflow }}-${{ github.event_name }}\n  cancel-in-progress: ${{ github.event_name == 'merge_group' }}",
				),
			),
			[
				'ci.yml: the workflow cancels in progress on concurrency group "ci-${{ github.workflow }}-${{ github.event_name }}", which two merge-queue entries can share; key it on github.ref or github.sha, or set cancel-in-progress: false',
			],
		);
	});

	it("refuses it on a job's concurrency too", () => {
		const text = `name: CI\non:\n  merge_group:\njobs:\n  build:\n    concurrency:\n      group: shared\n      cancel-in-progress: true\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n`;
		assert.equal(mergeGroupConcurrencyFindings("ci.yml", text).length, 1);
	});

	it("accepts a group keyed per entry, one that never cancels, and a workflow the queue does not run", () => {
		assert.deepEqual(
			mergeGroupConcurrencyFindings(
				"ci.yml",
				workflow(
					"[merge_group]",
					"  group: ${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}\n  cancel-in-progress: true",
				),
			),
			[],
		);
		assert.deepEqual(
			mergeGroupConcurrencyFindings(
				"ci.yml",
				workflow(
					"[merge_group]",
					"  group: shared\n  cancel-in-progress: false",
				),
			),
			[],
		);
		assert.deepEqual(
			mergeGroupConcurrencyFindings(
				"ci.yml",
				workflow(
					"[pull_request]",
					"  group: shared\n  cancel-in-progress: true",
				),
			),
			[],
		);
	});
});
