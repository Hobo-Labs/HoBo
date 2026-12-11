import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plan } from "./ci-lanes.mts";

function plan(event: string, base: string): Plan {
	return JSON.parse(
		execFileSync(
			process.execPath,
			[
				"--no-warnings",
				"scripts/ci/ci-lanes.mts",
				"plan",
				`--base=${base}`,
				`--event=${event}`,
			],
			{
				encoding: "utf8",
				env: { ...process.env, GITHUB_OUTPUT: "" },
				stdio: ["ignore", "pipe", "inherit"],
			},
		),
	) as Plan;
}

function dockerLogin(): void {
	execFileSync(
		"docker",
		[
			"login",
			"ghcr.io",
			"-u",
			process.env.GITHUB_ACTOR ?? "",
			"--password-stdin",
		],
		{
			input: process.env.GITHUB_TOKEN ?? "",
			stdio: ["pipe", "inherit", "inherit"],
		},
	);
}

function runLanes(lanes: string, args: readonly string[] = []): void {
	execFileSync(
		process.execPath,
		[
			"--no-warnings",
			"scripts/ci/ci-lanes.mts",
			"run",
			`--lanes=${lanes}`,
			...args,
		],
		{ stdio: "inherit" },
	);
}

function remainingLanes(lanes: string): string {
	try {
		return execFileSync(
			"timeout",
			[
				"10s",
				process.execPath,
				"--no-warnings",
				"scripts/ci/lane-checkpoints.mts",
				"verify",
				lanes,
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
		).trimEnd();
	} catch {
		return lanes;
	}
}

function verify(): void {
	const event = process.env.EVENT_NAME;
	if (event !== "pull_request" && event !== "merge_group") {
		throw new Error("ci:verify requires a pull request or merge group");
	}
	const base =
		event === "pull_request"
			? execFileSync("git", ["rev-parse", "HEAD^1"], {
					encoding: "utf8",
				}).trim()
			: (process.env.MERGE_GROUP_BASE_SHA ?? "");

	const scratch = mkdtempSync(join(tmpdir(), "hobo-scripts-test-plan-"));
	try {
		process.env.CI_BASE = base;
		process.env.CI_VERIFIED_PR_BASE = "";
		process.env.SCRIPTS_TESTS_PLAN = join(scratch, "selection");
		writeFileSync(process.env.SCRIPTS_TESTS_PLAN, "");
		const start = performance.now();
		const selected = plan(event, base);
		console.log(
			`PR impact gate planning: ${Math.round((performance.now() - start) / 1000)}s`,
		);
		const buckets = [...selected.buckets, ...selected.privileged];
		const planned = buckets.map((bucket) => bucket.lanes).join(",");
		const output = process.env.GITHUB_OUTPUT;
		if (output) appendFileSync(output, `planned-lanes=${planned}\n`);
		const lanes =
			event === "merge_group" && process.env.PROVEN_LANE_CHECKPOINT
				? remainingLanes(planned)
				: planned;
		if (buckets.some((bucket) => bucket.docker)) dockerLogin();
		const execution = performance.now();
		runLanes(lanes, ["--parallel-workspace", "--stop-on-failure"]);
		console.log(
			`PR impact gate lane execution: ${Math.round((performance.now() - execution) / 1000)}s`,
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

function verifyManual(): void {
	const suite = process.env.VERIFICATION_SUITE;
	const event = "workflow_dispatch";
	if (process.env.EVENT_NAME !== event || !suite) {
		throw new Error(
			"ci:verify-manual requires a selected manual verification suite",
		);
	}
	const selected = plan(event, "");
	const lanes = selected.planned.filter(
		(lane) => lane === suite || lane.startsWith(`${suite}:`),
	);
	if (!lanes.length)
		throw new Error(`No manual verification lanes for ${suite}`);
	const buckets = [...selected.buckets, ...selected.privileged];
	if (
		buckets.some(
			(bucket) =>
				bucket.docker &&
				bucket.lanes.split(",").some((lane) => lanes.includes(lane)),
		)
	) {
		dockerLogin();
	}
	runLanes(lanes.join(","));
}

switch (process.argv[2]) {
	case "verify":
		verify();
		break;
	case "verify-manual":
		verifyManual();
		break;
	default:
		throw new Error("Expected verify or verify-manual");
}
