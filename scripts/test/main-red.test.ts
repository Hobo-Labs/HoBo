import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { Http, JsonValue } from "../ci/ci-health.mts";
import {
	duplicateFixRefusals,
	failingTests,
	issueBody,
	issueTitle,
	redFiles,
	syncMainRed,
} from "../ci/main-red.mts";
import { github, landStacks } from "../dev/land-stacks.mts";

const redLog = readFileSync(
	new URL("./fixtures/main-red/red-run.txt", import.meta.url),
	"utf8",
);

const RED_TESTS = [
	{
		file: "test/fixture-paths-at-root.test.ts",
		test: "fixture paths at the filesystem root > no test names a made-up root the code could create",
	},
	{
		file: "packages/internal/providers/ci/gh-actions/test/cli-docker-driver.test.ts",
		test: "cli docker driver > reports a binary that never started",
	},
	{
		file: "scripts/test/lint-scope.test.ts",
		test: "gives Biome the same exclusions as the lint lane",
	},
];

type Call = Readonly<{
	path: string;
	method: string;
	body: JsonValue | undefined;
}>;

function fakeHttp(
	answers: (path: string, method: string) => JsonValue | undefined,
) {
	const calls: Call[] = [];
	const http: Http = {
		token: "",
		requests: () => calls.length,
		allowance: () => undefined,
		raw: () => Promise.reject(new Error("no raw reads")),
		github(path, request) {
			const method = request?.method ?? "GET";
			calls.push({
				path,
				method,
				body: request ? JSON.parse(request.body) : undefined,
			});
			return Promise.resolve(answers(path, method));
		},
	};
	return { http, calls };
}

const run = {
	repository: "Hobo-Labs/HoBo",
	runId: "7",
	sha: "abc1234",
	runUrl: "https://github.com/Hobo-Labs/HoBo/actions/runs/7",
};

const jobs = {
	jobs: [
		{
			id: 11,
			name: "Main integration",
			conclusion: "failure",
			html_url: "job-11",
		},
		{
			id: 12,
			name: "PR description",
			conclusion: "success",
			html_url: "job-12",
		},
	],
};

describe("main red: reading a red run", () => {
	it("names each failing test with its repository file, from vitest at the root and in a package and from node:test", () => {
		assert.deepEqual(failingTests(redLog, "HoBo"), RED_TESTS);
	});

	it("finds nothing in a green log", () => {
		assert.deepEqual(
			failingTests(
				" ✓  test/relevant-check-policy.test.ts (94 tests)\n",
				"HoBo",
			),
			[],
		);
	});

	it("keeps the failing files in the issue body, where stack:land reads them back", () => {
		const body = issueBody({
			check: "Main integration",
			tests: RED_TESTS,
			runUrl: "job-11",
			sha: "abc1234",
		});
		assert.match(
			body,
			/`test\/fixture-paths-at-root\.test\.ts`: fixture paths/,
		);
		assert.deepEqual(redFiles(body), [...RED_TESTS.map((t) => t.file)].sort());
		assert.deepEqual(redFiles("no marker here"), []);
	});
});

describe("main red: the issue", () => {
	it("opens one issue per failing check, titled main red: <check>", async () => {
		const { http, calls } = fakeHttp((path) =>
			path.includes("/jobs?")
				? jobs
				: path.includes("/issues?")
					? []
					: { number: 9 },
		);
		const done = await syncMainRed(
			http,
			{ ...run, conclusion: "failure" },
			() => Promise.resolve(redLog),
		);
		assert.deepEqual(done, ["opened #9"]);
		const opened = calls.find((call) => call.method === "POST");
		assert.ok(opened);
		const sent = opened.body as {
			title: string;
			body: string;
			labels: string[];
		};
		assert.equal(sent.title, issueTitle("Main integration"));
		assert.equal(sent.title, "main red: Main integration");
		assert.deepEqual(sent.labels, ["ci-health"]);
		assert.match(sent.body, /cli-docker-driver\.test\.ts/);
	});

	it("updates the open issue for the same check instead of opening another", async () => {
		const { http, calls } = fakeHttp((path) =>
			path.includes("/jobs?")
				? jobs
				: path.includes("/issues?")
					? [{ number: 4, title: "main red: Main integration", body: "" }]
					: {},
		);
		const done = await syncMainRed(
			http,
			{ ...run, conclusion: "failure" },
			() => Promise.resolve(redLog),
		);
		assert.deepEqual(done, ["updated #4"]);
		assert.equal(calls.filter((call) => call.method === "POST").length, 0);
	});

	it("closes every open main red issue once main is green, and leaves other ci-health issues alone", async () => {
		const { http, calls } = fakeHttp((path) =>
			path.includes("/issues?")
				? [
						{ number: 4, title: "main red: Main integration", body: "" },
						{ number: 5, title: "[ci-health] M1 stack not draining", body: "" },
					]
				: {},
		);
		const done = await syncMainRed(
			http,
			{ ...run, conclusion: "success" },
			() => Promise.resolve(""),
		);
		assert.deepEqual(done, ["closed #4"]);
		assert.deepEqual(
			calls.filter((call) => call.method === "PATCH").map((call) => call.path),
			["/repos/Hobo-Labs/HoBo/issues/4"],
		);
	});

	it("does nothing for a cancelled run", async () => {
		const { http, calls } = fakeHttp(() => []);
		assert.deepEqual(
			await syncMainRed(http, { ...run, conclusion: "cancelled" }, () =>
				Promise.resolve(""),
			),
			[],
		);
		assert.equal(calls.length, 1);
	});
});

describe("main red: a second fix", () => {
	const issues = [
		{
			number: 4,
			title: "main red: Main integration",
			files: ["test/fixture-paths-at-root.test.ts"],
		},
	];

	it("refuses a pull request that changes the red test's file while another open one already does", () => {
		assert.deepEqual(
			duplicateFixRefusals(
				6285,
				["packages/x/src/a.ts", "test/fixture-paths-at-root.test.ts"],
				issues,
				[
					{ number: 6288, files: ["test/fixture-paths-at-root.test.ts"] },
					{ number: 6290, files: ["docs/x.md"] },
				],
			),
			[
				"#6285: refused: main is red on test/fixture-paths-at-root.test.ts (#4 main red: Main integration) and #6288 already changes it; land that fix instead",
			],
		);
	});

	it("lets the first fix through, and a pull request that does not touch the red file", () => {
		assert.deepEqual(
			duplicateFixRefusals(
				6288,
				["test/fixture-paths-at-root.test.ts"],
				issues,
				[{ number: 6288, files: ["test/fixture-paths-at-root.test.ts"] }],
			),
			[],
		);
		assert.deepEqual(
			duplicateFixRefusals(6290, ["docs/x.md"], issues, [
				{ number: 6288, files: ["test/fixture-paths-at-root.test.ts"] },
			]),
			[],
		);
	});

	const recorded = (others: boolean) => {
		const calls: string[][] = [];
		const issue = {
			number: 4,
			title: "main red: Main integration",
			body: issueBody({
				check: "Main integration",
				tests: RED_TESTS,
				runUrl: "job-11",
				sha: "abc1234",
			}),
			labels: [{ name: "ci-health" }],
		};
		const open = [
			{
				number: 6285,
				title: "fix",
				draft: false,
				head: { ref: "b6285", sha: "5".repeat(40) },
				base: { ref: "main" },
			},
			...(others
				? [
						{
							number: 6288,
							title: "fix",
							draft: false,
							head: { ref: "b6288", sha: "8".repeat(40) },
							base: { ref: "main" },
						},
					]
				: []),
		];
		const runner = (command: string, ...args: string[]) => {
			calls.push([command, ...args]);
			const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
			if (command === "git" && args.includes("--is-shallow-repository"))
				return "false\n";
			if (command === "git" && args[0] === "ls-remote")
				return `${"5".repeat(40)}\t${args.at(-1)}\n`;
			if (command === "git" && args.includes("merge-base"))
				return "5".repeat(40);
			if (command === "git" && args[0] === "rev-parse")
				return `${"5".repeat(40)}\n`;
			if (command !== "gh") return "";
			if (path.includes("/actions/workflows/hobo-ci.yml/runs?"))
				return JSON.stringify({
					total_count: 1,
					workflow_runs: [
						{
							id: 17,
							run_number: 17,
							event: "pull_request",
							path: ".github/workflows/hobo-ci.yml",
							status: "completed",
							conclusion: "success",
							repository: { full_name: "Hobo-Labs/HoBo" },
							head_repository: { full_name: "Hobo-Labs/HoBo" },
							head_sha: "5".repeat(40),
							pull_requests: [{ number: 6285 }],
						},
					],
				});
			if (path.includes("/issues?")) return JSON.stringify([issue]);
			if (path.includes("/files"))
				return "test/fixture-paths-at-root.test.ts\n";
			if (path.includes("/pulls?")) return JSON.stringify(open);
			if (path.endsWith("/merge-async"))
				return JSON.stringify({ status: "enqueued", message: "queued" });
			if (args.includes(".allow_merge_commit")) return "false\n";
			if (path.includes("/rules/")) return "[]";
			return "";
		};
		return {
			gh: github(runner, "Hobo-Labs/HoBo", (...args) => runner("git", ...args)),
			calls,
		};
	};

	it("stack:land queues nothing when another open pull request already fixes the red file", () => {
		const { gh, calls } = recorded(true);
		const landing = landStacks(gh, { apply: true, only: 6285 });
		assert.ok(
			landing.report.some((line) =>
				line.startsWith(
					"#6285: refused: main is red on test/fixture-paths-at-root.test.ts",
				),
			),
			landing.report.join("\n"),
		);
		assert.equal(
			calls.some((call) => call.some((arg) => arg.endsWith("/merge-async"))),
			false,
		);
	});

	it("stack:land queues the only fix", () => {
		const { gh, calls } = recorded(false);
		landStacks(gh, { apply: true, only: 6285 });
		assert.ok(
			calls.some((call) => call.some((arg) => arg.endsWith("/merge-async"))),
		);
	});
});
