import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	type ExprValue,
	evaluateExpression,
	truthy,
} from "../ci/attested-jobs.mts";
import {
	type JobOutcome,
	needsGraph,
	type Settled,
	settleRun,
} from "../ci/job-results.mts";

const workflow = readFileSync(".github/workflows/hobo-ci.yml", "utf8");
const VALIDATORS = ["validate", "validate-parts", "validate-docker"];
const RECOVERY = [
	"validation-probe",
	"validate-direct",
	"direct-probe",
	"validate-retry",
];

function lookupIn(values: ReadonlyMap<string, ExprValue>) {
	return (path: string): ExprValue => {
		const value = values.get(path);
		if (value === undefined) throw new Error(`no value for ${path}`);
		return value;
	};
}

function settle(source: string, failing: string, checksFailed: boolean) {
	const graph = needsGraph(source);
	return settleRun(graph, {
		runCancelled: false,
		context: lookupIn(
			new Map<string, ExprValue>([
				["github.event_name", "merge_group"],
				["github.run_attempt", "1"],
				["github.ref", "refs/heads/gh-readonly-queue/main/pr-1-a"],
				["github.event.pull_request.draft", null],
			]),
		),
		outcome: (id): JobOutcome => {
			const outputs = {
				groups: "workspace",
				indexes: "[0,1]",
				"docker-lanes": '["data-live"]',
				retry: "false",
				"checks-failed": id === failing && checksFailed ? "true" : "",
			};
			return { result: id === failing ? "failure" : "success", outputs };
		},
	});
}

const recoveryResults = (settled: ReadonlyMap<string, Settled>) =>
	RECOVERY.map((id) => settled.get(id)?.result);

function expressionOf(text: string): string {
	const source = /^\$\{\{ (.+) \}\}$/u.exec(text)?.[1];
	assert.ok(source, text);
	return source;
}

function jobText(id: string, field: "outputs" | "strategy", key: string) {
	const job = needsGraph(workflow).get(id)?.job;
	const values: ReadonlyMap<string, ExprValue> = new Map(
		Object.entries(Object(job?.[field])),
	);
	return expressionOf(String(values.get(key)));
}

describe("the verdict on a run that has already failed a check", () => {
	for (const failing of VALIDATORS) {
		it(`goes straight to the gate when ${failing} failed a check`, () => {
			const settled = settle(workflow, failing, true);
			assert.deepEqual(
				recoveryResults(settled),
				RECOVERY.map(() => "skipped"),
			);
			assert.notEqual(settled.get("required-checks")?.result, "skipped");
		});

		it(`still probes when ${failing} lost its runner`, () => {
			assert.equal(
				settle(workflow, failing, false).get("validation-probe")?.result,
				"success",
			);
		});

		it(`would wait for the probe without the ${failing} condition`, () => {
			const condition = `needs.${failing}.outputs.checks-failed != 'true' && `;
			assert.ok(workflow.includes(condition));
			assert.equal(
				settle(workflow.replace(condition, ""), failing, true).get(
					"validation-probe",
				)?.result,
				"success",
			);
		});

		it(`has ${failing} report a failed check, never a lost runner`, () => {
			const source = jobText(failing, "outputs", "checks-failed");
			const reported = (status: string, checkout: string | null) =>
				evaluateExpression(
					source,
					lookupIn(
						new Map<string, ExprValue>([
							["job.status", status],
							["steps.checkout.outcome", checkout],
						]),
					),
				);
			assert.equal(reported("failure", "success"), "true");
			assert.equal(reported("failure", "failure"), "true");
			assert.equal(reported("failure", "skipped"), "");
			assert.equal(reported("failure", null), "");
			assert.equal(reported("cancelled", "success"), "");
			assert.equal(reported("success", "success"), "");
		});
	}

	it("stops the other groups of a merge group, and lets a pull request finish them", () => {
		const source = jobText("validate-parts", "strategy", "fail-fast");
		const stops = (event: string) =>
			truthy(
				evaluateExpression(
					source,
					lookupIn(new Map([["github.event_name", event]])),
				),
			);
		assert.equal(stops("merge_group"), true);
		assert.equal(stops("pull_request"), false);
	});
});
