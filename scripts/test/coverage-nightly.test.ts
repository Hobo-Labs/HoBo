import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { Http, JsonValue } from "../ci/ci-health.mts";
import { loadLanes } from "../ci/ci-lanes.mts";
import {
	MAX_NIGHTLY_PASS_AGE_DAYS,
	manualLanesVerdict,
	nightlyChecks,
	readManualLanes,
} from "../ci/manual-lanes.mts";

const root = join(import.meta.dirname, "..", "..");
const script = join(root, "scripts/ci/lanes/test-coverage.sh");
const { parse } = await import(
	createRequire(import.meta.url).resolve("yaml", {
		paths: [join(root, "packages/internal/providers/ci/gh-actions")],
	})
);
const text = readFileSync(
	join(root, ".github/workflows/coverage-nightly.yml"),
	"utf8",
);
const workflow = parse(text);
const shards = workflow.jobs["coverage-shards"];
const floors = workflow.jobs["coverage-floors"];
const scratch = mkdtempSync(join(tmpdir(), "coverage-nightly-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

describe("the nightly coverage workflow", () => {
	it("starts at an odd minute outside the busy hours, and on dispatch, but for no pull request", () => {
		assert.deepEqual(Object.keys(workflow.on).sort(), [
			"schedule",
			"workflow_dispatch",
		]);
		const [minute, hour] = workflow.on.schedule[0].cron.split(" ").map(Number);
		assert.equal(minute % 2, 1);
		assert.ok(hour < 13 || hour >= 19);
		assert.deepEqual(
			loadLanes().find(({ id }) => id === "test-coverage")?.events,
			[],
		);
	});

	it("takes at most two standard GitHub-hosted runners and reads only the repository", () => {
		assert.equal(shards.strategy["max-parallel"], 2);
		for (const relay of ["relay-coverage-shards", "relay-coverage-floors"])
			assert.deepEqual(workflow.jobs[relay].with, { github: "ubuntu-latest" });
		assert.deepEqual(workflow.permissions, { contents: "read" });
		assert.doesNotMatch(text, /secrets\./u);
	});

	it("runs every shard of the lane and then its floors, ignoring no failure", () => {
		const lane = loadLanes().find(({ id }) => id === "test-coverage");
		const selected = [
			...shards.strategy.matrix.shard,
			Number(floors.steps.at(-1).env.LANE_SHARD),
		];
		assert.deepEqual(
			selected,
			Array.from({ length: lane?.shards ?? 0 }, (_, shard) => shard),
		);
		for (const job of [shards, floors])
			for (const step of job.steps) {
				assert.equal(step.if, undefined);
				assert.equal(step["continue-on-error"], undefined);
			}
	});
});

describe("the coverage lane", () => {
	function lane(shard: number, reports: readonly number[], exit = 0) {
		const cwd = mkdtempSync(join(scratch, "lane-"));
		mkdirSync(join(cwd, ".tmp/coverage-reports"), { recursive: true });
		for (const report of reports)
			writeFileSync(join(cwd, `.tmp/coverage-reports/${report}.json`), "{}");
		const stubs = `pnpm() { echo "$*"; case "$*" in *test:coverage*) return ${exit} ;; esac; }
bash() { echo chromium; }`;
		const run = spawnSync(
			"bash",
			["-c", `${stubs}\n${readFileSync(script, "utf8")}`],
			{
				cwd,
				encoding: "utf8",
				env: { PATH: process.env.PATH ?? "", LANE_SHARD: String(shard) },
			},
		);
		return { status: run.status, commands: run.stdout.trim().split("\n") };
	}
	const every = Array.from({ length: 12 }, (_, shard) => shard);

	it("measures each twelfth into its own report and fails when the tests fail", () => {
		for (const shard of every)
			assert.match(
				lane(shard, []).commands.at(-1) ?? "",
				new RegExp(
					`^run test:coverage --shard=${shard + 1}/12 .*coverage-reports/${shard}\\.json$`,
					"u",
				),
			);
		assert.equal(lane(0, [], 1).status, 1);
	});

	it("merges only a complete set of reports and passes on a missed floor's exit code", () => {
		assert.deepEqual(lane(12, every), {
			status: 0,
			commands: [
				"run test:coverage --merge-reports=.tmp/coverage-reports --reporter=dot --silent",
			],
		});
		assert.equal(lane(12, every, 1).status, 1);
		for (const missing of every)
			assert.equal(
				lane(
					12,
					every.filter((report) => report !== missing),
				).status,
				1,
			);
	});
});

describe("the coverage floors", () => {
	it("keeps stand-in provider conformance suites on the nightly shard", () => {
		const suite = join(
			root,
			"packages/internal/providers/cloud/netlify/test/anonymous-site-live-conformance.test.ts",
		);
		assert.ok(existsSync(suite));
		assert.doesNotMatch(
			suite,
			/\/test\/live-[^/]+\.test\.ts$/u,
			"vitest.coverage.config.ts excludes **/test/live-*.test.ts from this lane",
		);
	});

	const measured = "scripts/lib/read-stdin.mts";
	function measure(...args: readonly string[]) {
		return spawnSync(
			"pnpm",
			[
				"exec",
				"vitest",
				"run",
				"--config",
				"vitest.coverage.config.ts",
				"--coverage.reporter=json-summary",
				`--coverage.reportsDirectory=${join(scratch, "coverage")}`,
				...args,
			],
			{ cwd: root, encoding: "utf8" },
		);
	}

	it("lets one shard pass below a floor and fails the merge of the same report", () => {
		const reports = join(scratch, "reports");
		const include = `--coverage.include=${measured}`;
		const shard = measure(
			"--shard=1/1",
			"--reporter=blob",
			`--outputFile.blob=${join(reports, "0.json")}`,
			include,
			"packages/internal/core/redaction/test/detectors.test.ts",
		);
		assert.equal(shard.status, 0, shard.stdout + shard.stderr);
		const merged = measure(`--merge-reports=${reports}`, include);
		assert.equal(merged.status, 1);
		assert.match(
			merged.stdout + merged.stderr,
			/does not meet global threshold/u,
		);
	});
});

describe("the nightly coverage signal", () => {
	const NOW = Date.parse("2026-12-23T12:00:00Z");
	type Run = readonly [daysAgo: number, conclusion: string, event: string];
	async function verdict(...runs: readonly Run[]) {
		const http: Http = {
			token: "",
			requests: () => 0,
			allowance: () => undefined,
			raw: () => Promise.reject(new Error("unused")),
			github: (path) => {
				const query = new URL(path, "https://example.test").searchParams;
				const event = query.get("event");
				assert.equal(query.get("branch"), "main");
				const listed: JsonValue = {
					workflow_runs: runs
						.filter(([, , started]) => event === null || started === event)
						.map(([daysAgo, conclusion], id) => ({
							id,
							conclusion,
							display_title: "HoBo coverage nightly",
							head_sha: "a".repeat(40),
							updated_at: new Date(NOW - daysAgo * 86_400_000).toISOString(),
							html_url: `https://example.test/${id}`,
						})),
				};
				return Promise.resolve(listed);
			},
		};
		const checks = nightlyChecks((path) =>
			readFileSync(join(root, path), "utf8"),
		);
		return manualLanesVerdict(
			await readManualLanes(http, "o/r", checks, NOW),
			NOW,
			"nightly",
		);
	}

	it("stays clear while a scheduled or dispatched run passed recently", async () => {
		for (const event of ["schedule", "workflow_dispatch"])
			assert.equal(
				(await verdict([MAX_NIGHTLY_PASS_AGE_DAYS, "success", event])).state,
				"clear",
			);
	});

	it("is raised by a scheduled run that failed, a missed floor included", async () => {
		for (const conclusion of ["failure", "timed_out", "startup_failure"]) {
			const raised = await verdict(
				[0, conclusion, "schedule"],
				[1, "success", "schedule"],
			);
			assert.equal(raised.state, "breach");
			assert.match(raised.summary, /nightly checks: 1 red/u);
		}
	});

	it("is raised when the nights pass without a run", async () => {
		const stale = await verdict([
			MAX_NIGHTLY_PASS_AGE_DAYS + 0.1,
			"success",
			"schedule",
		]);
		assert.equal(stale.state, "breach");
		assert.match(stale.summary, /nightly checks: 1 stale/u);
		assert.match(
			stale.evidence[0] ?? "",
			/gh workflow run coverage-nightly\.yml --ref main`$/u,
		);
		assert.match((await verdict()).summary, /1 never run/u);
	});

	it("is raised when every recent run was cancelled", async () => {
		assert.equal(
			(
				await verdict(
					[0, "cancelled", "schedule"],
					[MAX_NIGHTLY_PASS_AGE_DAYS + 1, "success", "schedule"],
				)
			).state,
			"breach",
		);
	});

	it("cannot be read once the workflow loses its schedule", () => {
		assert.throws(
			() => nightlyChecks(() => "on:\n  workflow_dispatch:\njobs:\n"),
			/coverage-nightly\.yml must run on schedule/u,
		);
	});
});
