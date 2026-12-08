import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { asList, asObject, asText } from "../ci/attestation.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

const jobs = asObject(
	workflowDocument(readFileSync(".github/workflows/hobo-ci.yml", "utf8")).jobs,
);
if (!jobs) throw new Error("CI jobs are unavailable");

describe("parallel CI fabric", () => {
	it("runs each planned bucket in its own reusable workflow", () => {
		for (const [name, output, privileged] of [
			["lanes", "buckets", false],
			["lanes-privileged", "privileged", true],
		] as const) {
			const job = asObject(jobs[name]);
			const strategy = asObject(job?.strategy);
			const matrix = asObject(strategy?.matrix);
			const inputs = asObject(job?.with);
			assert.equal(job?.uses, "./.github/workflows/lane-bucket.yml");
			assert.equal(strategy?.["fail-fast"], false);
			assert.equal(
				matrix?.bucket,
				`\${{ fromJSON(needs.validate.outputs.${output}) }}`,
			);
			assert.equal(inputs?.lanes, "${{ matrix.bucket.lanes }}");
			assert.equal(
				inputs?.["ci-base"],
				"${{ needs.validate.outputs.ci-base }}",
			);
			assert.equal(inputs?.privileged === true, privileged);
		}
	});

	it("reports success only when every planned bucket succeeded", () => {
		const gate = asObject(jobs["required-checks"]);
		assert.deepEqual(gate?.needs, [
			"relay-required-checks",
			"validate",
			"lanes",
			"lanes-privileged",
		]);
		const steps = asList(gate?.steps)?.map(asObject) ?? [];
		const script = asText(steps[0]?.run);
		assert.ok(script);
		for (const plan of ["success", "failure", "cancelled"]) {
			for (const any of ["true", "false", ""]) {
				for (const result of ["success", "failure", "cancelled", "skipped"]) {
					for (const privilegedAny of ["true", "false", ""]) {
						for (const privileged of [
							"success",
							"failure",
							"cancelled",
							"skipped",
						]) {
							const run: { status: number | null } = spawnSync(
								"bash",
								[
									"-c",
									`jq() { printf '{}'; }\ncurl() { cat >/dev/null; }\n${script}`,
								],
								{
									env: {
										...process.env,
										PLAN_RESULT: plan,
										LANES_ANY: any,
										LANES_RESULT: result,
										PRIVILEGED_ANY: privilegedAny,
										PRIVILEGED_RESULT: privileged,
										GH_TOKEN: "test",
										HEAD_SHA: "test",
										GITHUB_API_URL: "https://example.invalid",
										GITHUB_REPOSITORY: "owner/repo",
									},
								},
							);
							const matches = (present: string, state: string) =>
								(present === "true" && state === "success") ||
								(present === "false" && state === "skipped");
							assert.equal(
								run.status === 0,
								plan === "success" &&
									matches(any, result) &&
									matches(privilegedAny, privileged),
								JSON.stringify({
									plan,
									any,
									result,
									privilegedAny,
									privileged,
								}),
							);
						}
					}
				}
			}
		}
	});
});
