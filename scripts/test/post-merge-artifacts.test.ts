import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { postMergeArtifactFindings } from "../checks/post-merge-artifacts.mts";

const WORKFLOW = new Map([
	[
		"ship.yml",
		`on:
  push:
permissions:
  contents: read
jobs:
  build:
    steps:
      - uses: actions/upload-artifact@0123456789012345678901234567890123456789
  route:
    steps:
      - run: echo route
  publish:
    needs: [route, build]
    permissions:
      packages: write
    steps:
      - run: echo publish
`,
	],
]);
const lane = (events: string[], from: string) => ({ events, from });
const reasons = { "ship.yml#publish": "publishes what build made" };

describe("post-merge artifacts", () => {
	it("refuses a job that builds or publishes one with no pull request lane and no reason", () => {
		const found = postMergeArtifactFindings(
			WORKFLOW,
			[lane(["workflow_dispatch"], ".github/workflows/ship.yml#build")],
			{},
		);
		assert.deepEqual(
			found.map((finding) => finding.split(": ")[0]),
			["ship.yml#build", "ship.yml#publish"],
		);
	});

	it("accepts a pull request lane for one and a recorded reason for the other", () => {
		assert.deepEqual(
			postMergeArtifactFindings(
				WORKFLOW,
				[lane(["pull_request"], ".github/workflows/ship.yml#build")],
				reasons,
			),
			[],
		);
	});

	it("refuses a reason that no longer excuses anything", () => {
		const found = postMergeArtifactFindings(
			WORKFLOW,
			[
				lane(["pull_request"], ".github/workflows/ship.yml#build"),
				lane(["pull_request"], ".github/workflows/ship.yml#publish"),
			],
			{ ...reasons, "ship.yml#gone": "removed" },
		);
		assert.match(
			found.join("\n"),
			/ship\.yml#publish: .*has a pull request lane/u,
		);
		assert.match(found.join("\n"), /ship\.yml#gone: .*is not a job/u);
	});
});
