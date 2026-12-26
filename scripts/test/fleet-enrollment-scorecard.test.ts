import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { scorecard } from "../ci/fleet-enrollment-scorecard.mts";

it("commits the scorecard its generator writes", () => {
	assert.equal(
		readFileSync("docs/ci/fleet-enrollment-scorecard.md", "utf8"),
		scorecard,
	);
});
