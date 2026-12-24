import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Reporter } from "vitest/node";
import SlowTestReporter, {
	findSlowTests,
	slowTestSummary,
} from "../lib/vitest-slow-test-reporter.ts";

const repository = fileURLToPath(new URL("../..", import.meta.url));
let directory: string;

beforeAll(() => {
	directory = mkdtempSync(join(tmpdir(), "hobo-slow-tests-"));
});
afterAll(() => {
	rmSync(directory, { recursive: true, force: true });
});

const timed = (fullName: string, duration?: number, timeout?: number) => ({
	fullName,
	options: { timeout },
	diagnostic: () => (duration === undefined ? undefined : { duration }),
});

describe("slow test report", () => {
	it("is a reporter Vitest can call", () => {
		const reporter: Reporter = new SlowTestReporter();
		expect(reporter.onTestRunEnd).toBeTypeOf("function");
	});

	it("compares each test with its own limit and reports only those over half", () => {
		const run = findSlowTests([
			{
				moduleId: "/repo/test/a.test.ts",
				children: {
					allTests: () => [
						timed("over", 5_001, 10_000),
						timed("exactly half", 5_000, 10_000),
						timed("same time, larger limit", 5_001, 60_000),
						timed("no limit", 5_001, 0),
						timed("skipped", undefined, 10_000),
					],
				},
			},
		]);
		expect(run).toEqual({
			checked: 3,
			slow: [
				{
					file: "/repo/test/a.test.ts",
					name: "over",
					durationMs: 5_001,
					limitMs: 10_000,
				},
			],
		});
	});

	it("puts the test nearest its limit first and keeps names inside their cell", () => {
		const slow = [
			{
				file: "/repo/a.test.ts",
				name: "a | b",
				durationMs: 6_000,
				limitMs: 10_000,
			},
			{ file: "/repo/b.test.ts", name: "c", durationMs: 900, limitMs: 1_000 },
		];
		const rows = slowTestSummary(
			[
				{ checked: 7, slow },
				{ checked: 5, slow: [] },
			],
			"/repo",
		).split("\n");
		expect(rows).toContain(
			"2 of 12 timed tests used more than 50% of their time limit. This is a warning and fails nothing.",
		);
		expect(rows.slice(-2)).toEqual([
			"| b.test.ts | c | 0.9 s | 1.0 s | 90% |",
			"| a.test.ts | a \\| b | 6.0 s | 10.0 s | 60% |",
		]);
	});

	it("reports a real test over its limit and not one under it, through a lane into the job summary", () => {
		const summary = join(directory, "summary.md");
		writeFileSync(
			join(directory, "slow.json"),
			JSON.stringify({
				id: "slow",
				events: ["pull_request"],
				verdict: "tree",
			}),
		);
		writeFileSync(
			join(directory, "slow.sh"),
			`"${process.execPath}" node_modules/vitest/vitest.mjs run --config scripts/test/fixtures/slow-tests/vitest.config.ts || true\n`,
		);
		const lane = spawnSync(
			process.execPath,
			[
				"--no-warnings",
				"scripts/ci/ci-lanes.mts",
				"run",
				"--lanes=slow",
				`--dir=${directory}`,
				`--out=${join(directory, "out")}`,
			],
			{
				cwd: repository,
				encoding: "utf8",
				env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
			},
		);
		expect(lane.status, lane.stdout).toBe(0);
		const text = readFileSync(summary, "utf8");
		expect(text).toContain("1 of 2 timed tests");
		expect(text).toContain(
			"| scripts/test/fixtures/slow-tests/limits.fixture.ts | runs out its limit |",
		);
		expect(text).not.toContain("finishes far inside its limit");
	});
});
