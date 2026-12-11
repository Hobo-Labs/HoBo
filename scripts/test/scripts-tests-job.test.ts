import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadLanes, plan } from "../ci/ci-lanes.mts";
import { packagesScriptsTestsImport } from "../ci/scripts-test-imports.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

describe("manual scripts verification", () => {
	const lanes = loadLanes("scripts/ci/lanes");

	it("plans harness suites only in the manually dispatched workflow", () => {
		for (const event of ["workflow_dispatch", "pull_request", "merge_group"]) {
			const { planned } = plan({
				event,
				lanes,
				changed: null,
				attestedJobs: [],
				scope: () => ({ needed: true, reason: "fixture" }),
				targetSeconds: 180,
				maxBuckets: 3,
				cpus: 4,
			});
			for (const suite of ["scripts-tests", "ci-guard"])
				assert.equal(planned.includes(suite), event === "workflow_dispatch");
		}
		const workflow = readFileSync(".github/workflows/verification.yml", "utf8");
		assert.match(workflow, /^  workflow_dispatch:/mu);
		assert.doesNotMatch(
			workflow,
			/^  (?:pull_request|merge_group|push|schedule):/mu,
		);
		assert.match(workflow, /^          - scripts-tests$/mu);
		assert.match(workflow, /^          - ci-guard$/mu);
	});

	it("builds imported packages before it runs the script and root harness tests", () => {
		const script = readFileSync("scripts/ci/lanes/scripts-tests.sh", "utf8");
		const build = script.indexOf("pnpm exec turbo run build");
		assert.ok(build >= 0);
		assert.ok(script.indexOf("pnpm run test:scripts --include-manual") > build);
		assert.ok(script.indexOf("pnpm run test:root --manual") > build);
		assert.ok(packagesScriptsTestsImport().includes("@hobo/core"));
	});
});
