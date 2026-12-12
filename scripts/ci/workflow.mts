import { execFileSync } from "node:child_process";
import { appendFileSync, globSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

export function verificationContext() {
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

	return { event, base };
}

export function planVerification(
	event: "pull_request" | "merge_group",
	base: string,
): Plan {
	const file = process.env.RUNNER_TEMP
		? join(process.env.RUNNER_TEMP, "hobo-verification-plan.json")
		: undefined;
	const head = file
		? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
		: "";
	const key = JSON.stringify([event, base, head]);
	if (file) {
		try {
			const saved = JSON.parse(readFileSync(file, "utf8")) as {
				key: string;
				plan: Plan;
			};
			if (saved.key === key) return saved.plan;
		} catch {}
	}
	const start = performance.now();
	const selected = plan(event, base);
	console.log(
		`PR impact gate planning: ${Math.round((performance.now() - start) / 1000)}s`,
	);
	if (file) writeFileSync(file, JSON.stringify({ key, plan: selected }));
	return selected;
}

function verify(): void {
	const { event, base } = verificationContext();
	process.env.CI_BASE = base;
	process.env.CI_VERIFIED_PR_BASE = "";
	const selected = planVerification(event, base);
	const buckets = [...selected.buckets, ...selected.privileged];
	const planned = buckets.map((bucket) => bucket.lanes).join(",");
	const output = process.env.GITHUB_OUTPUT;
	if (output) appendFileSync(output, `planned-lanes=${planned}\n`);
	const lanes =
		event === "merge_group" && process.env.PROVEN_LANE_CHECKPOINT
			? remainingLanes(planned)
			: planned;
	if (buckets.some((bucket) => bucket.docker)) dockerLogin();
	const localCache = process.env.TURBO_CACHE_DIR || ".turbo/cache";
	if (
		!(process.env.TURBO_CACHE ?? "")
			.split(",")
			.some((item) => item.startsWith("remote:")) &&
		globSync("*.tar.zst", { cwd: localCache }).length === 0
	)
		process.env.HOBO_CI_BATCH_BUILD = "1";
	const execution = performance.now();
	runLanes(lanes, ["--parallel-workspace", "--stop-on-failure"]);
	console.log(
		`PR impact gate lane execution: ${Math.round((performance.now() - execution) / 1000)}s`,
	);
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

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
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
}
