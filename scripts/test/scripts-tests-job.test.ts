import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLanes, plan } from "../ci/ci-lanes.mts";
import { packagesScriptsTestsImport } from "../ci/scripts-test-imports.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

describe("scheduled and manual scripts verification", () => {
	const lanes = loadLanes("scripts/ci/lanes");

	it("plans the whole harness suites only in the verification workflow", () => {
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
			for (const suite of ["scripts-tests", "ci-guard", "ci-runner-image"])
				assert.equal(planned.includes(suite), event === "workflow_dispatch");
			assert.equal(
				planned.includes("reached-scripts-tests"),
				event === "pull_request",
			);
			assert.equal(planned.includes("ci-deps-image"), event !== "merge_group");
		}
		const workflow = readFileSync(".github/workflows/verification.yml", "utf8");
		const atIndent = (spaces: number, pattern: string) =>
			new RegExp(`^${" ".repeat(spaces)}${pattern}`, "mu");
		assert.match(workflow, atIndent(2, "workflow_dispatch:"));
		assert.doesNotMatch(
			workflow,
			atIndent(2, "(?:pull_request|merge_group|push):"),
		);
		const workflowOption = (suite: string) => atIndent(10, `- ${suite}$`);
		assert.match(workflow, workflowOption("scripts-tests"));
		assert.match(workflow, workflowOption("ci-guard"));
		assert.match(workflow, workflowOption("ci-runner-image"));
		assert.match(workflow, workflowOption("ci-deps-image"));
	});

	it("prepares Chromium for the nightly scripts suite", () => {
		const lane = readFileSync("scripts/ci/lanes/scripts-tests.sh", "utf8");
		assert.match(
			lane,
			/scripts\/ci\/chromium\.sh[\s\S]*export PLAYWRIGHT_CHROMIUM_PATH=[\s\S]*pnpm run test:scripts/u,
		);
	});

	it("gives every verification schedule its own suite", () => {
		const workflow = readFileSync(".github/workflows/verification.yml", "utf8");
		const crons = [...workflow.matchAll(/^ {4}- cron: "(.+)"$/gmu)].flatMap(
			([, cron]) => cron ?? [],
		);
		const [, expression = ""] =
			/^run-name: Verify \$\{\{ (.+) \}\}$/mu.exec(workflow) ?? [];
		const suiteOf = (cron: string) =>
			expression.split(" || ").flatMap((term) => {
				const [test = "", value] = term.split(" && ");
				if (value === undefined) return /^'(.+)'$/u.exec(test)?.[1] ?? [];
				return test === `github.event.schedule == '${cron}'`
					? value.replaceAll("'", "")
					: [];
			})[0];
		assert.deepEqual(crons.map(suiteOf).sort(), [
			"ci-guard",
			"deep-tests",
			"scripts-tests",
		]);
		assert.equal(workflow.split(expression).length - 1, 4);
	});

	it("builds imported packages before it runs the script and root harness tests", () => {
		const script = readFileSync("scripts/ci/lanes/scripts-tests.sh", "utf8");
		const build = script.indexOf("pnpm exec turbo run build");
		assert.ok(build >= 0);
		assert.ok(script.indexOf("pnpm run test:scripts --include-manual") > build);
		assert.ok(script.indexOf("pnpm run test:root --manual") > build);
		for (const suite of [
			"pnpm --filter @hobo/agent-skills run test",
			'node --test ".agents/skills/optimizexp/harness/test/*.test.mts"',
			"pnpm exec vitest run .optimizexp/features deploy/fleet/test",
		])
			assert.ok(script.indexOf(suite) > build, suite);
		assert.ok(packagesScriptsTestsImport().includes("@hobo/core"));
	});

	it("provides Chromium only when the reached scripts tests need it", () => {
		const lane = lanes.find(({ id }) => id === "reached-scripts-tests");
		assert.equal(lane?.needs.browser, true);
		const directory = mkdtempSync(join(tmpdir(), "hobo-reached-browser-"));
		try {
			const stub = (name: string, body: string) =>
				writeFileSync(join(directory, name), `#!/usr/bin/env bash\n${body}\n`, {
					mode: 0o755,
				});
			stub("git", "exit 0");
			stub("node", 'if [[ "$*" == *--reached* ]]; then echo "$SELECTED"; fi');
			stub("chromium", 'echo "Chromium 123"');
			stub("pnpm", 'echo "$PLAYWRIGHT_CHROMIUM_PATH"');
			for (const selected of [
				"scripts/test/impeccable-framework-capture.test.ts",
				"scripts/test/impeccable-session-recovery.test.ts",
				"scripts/test/scripts-tests-job.test.ts",
			]) {
				const result = spawnSync(
					"bash",
					["scripts/ci/lanes/reached-scripts-tests.sh"],
					{
						encoding: "utf8",
						env: {
							...process.env,
							PATH: `${directory}:${process.env.PATH ?? ""}`,
							CI_BASE: "HEAD",
							LANE_TMP: directory,
							PLAYWRIGHT_CHROMIUM_PATH: "",
							SELECTED: selected,
						},
					},
				);
				assert.equal(result.status, 0, result.stderr);
				assert.equal(
					result.stdout.trim(),
					selected.includes("impeccable") ? join(directory, "chromium") : "",
					selected,
				);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("builds a runner image manually without publishing it", () => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-manual-image-"));
		const log = join(directory, "calls");
		try {
			writeFileSync(
				join(directory, "node"),
				'#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$IMAGE_CALLS"\n[[ "$*" == *ensure-ci-worker-image.mts* ]] && exit 1\nexit 0\n',
				{ mode: 0o755 },
			);
			const result = spawnSync(
				"bash",
				["scripts/ci/lanes/ci-runner-image.sh"],
				{
					encoding: "utf8",
					env: {
						...process.env,
						PATH: `${directory}:${process.env.PATH ?? ""}`,
						EVENT_NAME: "workflow_dispatch",
						GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
						IMAGE_CALLS: log,
						LANE_ARTIFACTS: directory,
					},
				},
			);
			assert.equal(result.status, 0, result.stderr);
			assert.ok(existsSync(log));
			const calls = readFileSync(log, "utf8");
			assert.match(calls, /run-job-command-report\.mts/u);
			assert.doesNotMatch(calls, /push-ci-runner-image-ghcr\.mts/u);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("gives the reached tests a browser only when one of them opens it", () => {
		const lane = lanes.find(({ id }) => id === "reached-scripts-tests");
		assert.equal(lane?.needs.browser, true);
		const directory = mkdtempSync(join(tmpdir(), "hobo-reached-browser-"));
		const stub = (name: string, body: string) =>
			writeFileSync(join(directory, name), `#!/usr/bin/env bash\n${body}\n`, {
				mode: 0o755,
			});
		stub("git", "exit 0");
		stub("chromium", "echo fixture");
		stub(
			"node",
			'[[ "$*" == *--reached ]] && printf "%s\\n" "$REACHED"; exit 0',
		);
		stub("pnpm", 'printf "browser=%s" "${PLAYWRIGHT_CHROMIUM_PATH:-none}"');
		const browserFor = (reached: string) => {
			const { PLAYWRIGHT_CHROMIUM_PATH: _, ...env } = process.env;
			const result = spawnSync(
				"bash",
				["scripts/ci/lanes/reached-scripts-tests.sh"],
				{
					encoding: "utf8",
					env: {
						...env,
						PATH: `${directory}:${env.PATH ?? ""}`,
						CI_BASE: "HEAD",
						LANE_TMP: directory,
						REACHED: reached,
					},
				},
			);
			assert.equal(result.status, 0, result.stderr);
			return result.stdout;
		};
		try {
			assert.equal(
				browserFor(
					"scripts/test/scripts-tests-job.test.ts\nscripts/test/impeccable-session-recovery.test.ts",
				),
				`browser=${join(directory, "chromium")}`,
			);
			assert.equal(
				browserFor("scripts/test/scripts-test-selection.test.ts"),
				"browser=none",
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
