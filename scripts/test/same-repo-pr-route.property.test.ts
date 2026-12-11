import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { routeClass } from "../ci/route-runner.mts";

describe("same-repository PR routing class", () => {
	it("never classifies a fork pull request as same-repo pr", () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u),
				fc.stringMatching(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u),
				(base, head) => {
					fc.pre(base.toLowerCase() !== head.toLowerCase());
					const payload = {
						pull_request: {
							base: { repo: { full_name: base } },
							head: { repo: { full_name: head } },
						},
					};
					assert.equal(routeClass("pull_request", payload), "fork");
				},
			),
			{ numRuns: 64 },
		);
	});

	it("treats matching base and head repo as pr", () => {
		const repo = "Hobo-Labs/HoBo";
		const payload = {
			pull_request: {
				base: { repo: { full_name: repo } },
				head: { repo: { full_name: repo.toUpperCase() } },
			},
		};
		assert.equal(routeClass("pull_request", payload), "pr");
	});
});
