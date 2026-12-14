import {
	occurrences,
	replaceOnce,
	repoPath,
	scratchVitestMutants,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [
	string,
	string,
	string,
	string,
	number,
	number,
])[] = [
	[
		"ID validator",
		"src/workflow-value.ts",
		"if (Object(runId) === runId || !isJsonString(runId) || runId.length === 0)",
		"if (false)",
		1,
		0
	],
	[
		"ID object conversion",
		"src/workflow-value.ts",
		"if (Object(runId) === runId || !isJsonString(runId) || runId.length === 0)",
		"if (!isJsonString(runId) || String(runId) !== runId || runId.length === 0)",
		1,
		0
	],
	[
		"start ID",
		"src/workflow.ts",
		"const runId = requireWorkflowRunId(\n\t\t\t\trequestedRunId === undefined ? `run-${randomUUID()}` : requestedRunId,\n\t\t\t);",
		"const runId = requestedRunId === undefined ? `run-${randomUUID()}` : requestedRunId;",
		1,
		0
	],
	[
		"resume ID",
		"src/workflow.ts",
		"const id = requireWorkflowRunId(runId);",
		"const id = runId;",
		2,
		0
	],
	[
		"journal ID",
		"src/workflow.ts",
		"const id = requireWorkflowRunId(runId);",
		"const id = runId;",
		2,
		1
	],
	[
		"null ID default",
		"src/workflow.ts",
		"requestedRunId === undefined ? `run-${randomUUID()}` : requestedRunId,",
		"requestedRunId ?? `run-${randomUUID()}`,",
		1,
		0
	]
];

await scratchVitestMutants({
	source: "packages/internal/runtime/core",
	scratchName: "runtime",
	prefix: "hobo-workflow-id-mutant-",
	config: repoPath(
		".agents/skills/verify-workflow-replay/models/vitest.config.mts",
	),
	test: "test/authoring/workflow-id-boundary.test.ts",
	cases,
	name: ([name]) => name,
	target: ([, relative]) => relative,
	mutate: (original, [name, , before, after, count, index]) => {
		const found = occurrences(original, before);
		if (found !== count)
			throw new Error(
				`${name}: expected ${count} mutation sites, found ${found}`,
			);
		const position =
			index === 0 ? original.indexOf(before) : original.lastIndexOf(before);
		return (
			original.slice(0, position) +
			replaceOnce(original.slice(position), before, after)
		);
	},
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${output}`,
	restoredFailure: (output) => `restored run-ID checks failed:\n${output}`,
	restoredMessage: "Restored run-ID checks passed",
});
