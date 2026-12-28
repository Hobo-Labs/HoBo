import assert from "node:assert/strict";
import { test } from "node:test";
import { checks, denialReport } from "../checks/agent-denials.mts";

function completed() {
	return checks.map(([, file, ...names]) => ({
		file,
		state: "passed" as const,
		tests: names.map((name) => ({ name, state: "passed" as const })),
	}));
}

test("requires a successful result for each named case in its own suite", () => {
	const suites = completed();
	assert.equal(denialReport(suites, 0).passed, true);
	assert.equal(denialReport(suites, 1).passed, false);
	const [first, ...rest] = suites;
	assert.ok(first);
	assert.equal(denialReport(rest, 0).passed, false);
	assert.equal(denialReport([first, ...suites], 0).passed, false);
	assert.equal(
		denialReport([{ ...first, state: "failed" }, ...rest], 0).passed,
		false,
	);
	const [required] = first.tests;
	assert.ok(required);
	for (const state of ["skipped", "pending", "failed"] as const) {
		assert.equal(
			denialReport(
				[{ ...first, tests: [{ name: required.name, state }] }, ...rest],
				0,
			).passed,
			false,
		);
	}
	assert.equal(
		denialReport([{ ...first, tests: [required, required] }, ...rest], 0)
			.passed,
		false,
	);
});

test("never exports unexpected test names or file paths when a required case disappears", () => {
	const [first, second, ...rest] = completed();
	assert.ok(first && second);
	const renamed = {
		...first,
		tests: [{ name: "synthetic-private", state: "passed" as const }],
	};
	const report = denialReport([renamed, second, ...rest], 0);
	assert.equal(report.passed, false);
	assert.doesNotMatch(JSON.stringify(report), /synthetic-private/);
	const moved = denialReport(
		[first, { ...second, file: "private-data" }, ...rest],
		0,
	);
	assert.equal(moved.passed, false);
	assert.doesNotMatch(JSON.stringify(moved), /private-data/);
});
