import assert from "node:assert/strict";
import { test } from "node:test";
import { cascadingLeaves } from "../check-proof-cascade.ts";

const leaf = "src/draft/technical-proofs/example-contract";

test("a leaf whose source changed cascades into its rollups", () => {
	assert.deepEqual(cascadingLeaves([`${leaf}/src/example.ts`]), [leaf]);
});

test("a leaf whose changes stay inside test/ does not cascade", () => {
	assert.deepEqual(cascadingLeaves([`${leaf}/test/example.test.ts`]), []);
});

test("a leaf with test and source changes still cascades once", () => {
	assert.deepEqual(
		cascadingLeaves([`${leaf}/test/example.test.ts`, `${leaf}/proof.json`]),
		[leaf],
	);
});

test("exp proofs follow the same rule and epic proofs never cascade", () => {
	const exp = "src/draft/exp-proofs/dx/example-flow";
	assert.deepEqual(
		cascadingLeaves([
			`${exp}/test/flow.test.ts`,
			`${exp}/README.md`,
			"src/draft/epic-proofs/example-epic/src/index.ts",
		]),
		[exp],
	);
});
