import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	boatPoolUsable,
	DEFAULT_MAX_WAIT_SECONDS,
	describePoolHealth,
	main,
	poolHealth,
	PROBE_WORKFLOW_PATH,
	type RouteDecision,
	type SeenJob,
} from "../ci/route-runner.mts";

const NOW = Date.parse("2026-11-10T18:00:00Z");
const COMMITTED = readFileSync(
	new URL("../../.hobo/ci.json", import.meta.url),
	"utf8",
);
const at = (secondsAgo: number) =>
	new Date(NOW - secondsAgo * 1000).toISOString();
const waiting = (label: string, seconds: number): SeenJob => ({
	runId: 1,
	labels: [label],
	createdAtMs: NOW - seconds * 1000,
});
const taken = (label: string, waited: number, ago: number): SeenJob => ({
	runId: 1,
	labels: [label],
	createdAtMs: NOW - (ago + waited) * 1000,
	startedAtMs: NOW - ago * 1000,
});

type ApiJob = Readonly<{
	run_id: number;
	status: string;
	conclusion?: string;
	labels: readonly string[];
	runner_name?: string;
	created_at: string;
	started_at?: string;
	completed_at?: string;
}>;

const job = (input: {
	label: string;
	wait: number;
	ago: number;
	conclusion?: string;
	duration?: number;
	status?: string;
}): ApiJob => ({
	run_id: 7,
	status: input.status ?? "completed",
	conclusion: input.conclusion ?? "success",
	labels: [input.label],
	runner_name: "ref-1-ci-HoBo-1",
	created_at: at(input.ago + input.wait),
	started_at: at(input.ago),
	completed_at: at(Math.max(0, input.ago - (input.duration ?? 30))),
});
const refusedAtStart = (label: string, ago: number) =>
	job({
		label,
		wait: 10,
		ago,
		conclusion: "failure",
		duration: 5,
	});
const timely = (label: string) =>
	job({ label, wait: 5, ago: 60, conclusion: "success", duration: 30 });
const slow = (label: string, ago: number) =>
	job({
		label,
		wait: DEFAULT_MAX_WAIT_SECONDS + 30,
		ago,
		conclusion: "success",
		duration: 30,
	});
const boatDown = [refusedAtStart("boat", 900), refusedAtStart("boat", 800)];
const boatHealthy = [timely("boat"), timely("boat")];
const boatDegraded = [
	timely("boat"),
	slow("boat", 300),
	slow("boat", 600),
	slow("boat", 900),
];
const boatStuck: readonly ApiJob[] = [
	{
		run_id: 7,
		status: "queued",
		labels: ["boat"],
		created_at: at(DEFAULT_MAX_WAIT_SECONDS),
	},
];

const printedBy = async (
	run: () => Promise<RouteDecision>,
): Promise<RouteDecision> => {
	const log = console.log;
	console.log = () => undefined;
	try {
		return await run();
	} finally {
		console.log = log;
	}
};

const routeBoat = (input: {
	event: string;
	jobs?: readonly ApiJob[];
	token?: string | undefined;
	fetch?: typeof fetch | undefined;
	includeOwnRun?: boolean | undefined;
	route?: string | undefined;
	output?: string | undefined;
}) => {
	const asked: string[] = [];
	const fetchImpl: typeof fetch =
		input.fetch ??
		(async (url) => {
			asked.push(String(url));
			const path = String(url);
			if (path.includes("/jobs"))
				return Response.json({ jobs: input.jobs ?? [] });
			return Response.json({ workflow_runs: [] });
		});
	const argv = [
		"--route",
		input.route ?? "boat",
		...(input.includeOwnRun ? ["--include-own-run", "true"] : []),
	];
	const env: NodeJS.ProcessEnv = {
		GITHUB_EVENT_NAME: input.event,
		GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
		GITHUB_RUN_ID: "7",
		GITHUB_API_URL: "https://api.github.com",
	};
	if (input.token !== undefined) env.GITHUB_TOKEN = input.token;
	if (input.output !== undefined) env.GITHUB_OUTPUT = input.output;
	return printedBy(() =>
		main(argv, env, {
			routingConfig: COMMITTED,
			now: () => NOW,
			fetch: fetchImpl,
		}),
	).then((decision) => ({ decision, asked }));
};

describe("whether a pinned Boat pool is usable", () => {
	const health = (jobs: readonly SeenJob[]) =>
		poolHealth(jobs, "boat", NOW, DEFAULT_MAX_WAIT_SECONDS);

	it("keeps Boat for a healthy pool, and for an unproven or degraded pool off a merge group", () => {
		const healthy = health([taken("boat", 5, 60), taken("boat", 10, 600)]);
		assert.equal(healthy.state, "healthy");
		assert.equal(boatPoolUsable(healthy, "merge_group"), true);
		assert.equal(boatPoolUsable(healthy, "workflow_dispatch"), true);
		const unproven = health([]);
		assert.equal(unproven.state, "unproven");
		assert.equal(boatPoolUsable(unproven, "merge_group"), false);
		assert.equal(boatPoolUsable(unproven, "workflow_dispatch"), true);
		const degraded = health([
			taken("boat", 5, 60),
			taken("boat", DEFAULT_MAX_WAIT_SECONDS + 30, 300),
			taken("boat", DEFAULT_MAX_WAIT_SECONDS + 30, 600),
			taken("boat", DEFAULT_MAX_WAIT_SECONDS + 30, 900),
		]);
		assert.equal(degraded.state, "degraded");
		assert.equal(boatPoolUsable(degraded, "merge_group"), false);
		assert.equal(boatPoolUsable(degraded, "workflow_dispatch"), true);
	});

	it("treats a Boat job that waited past the limit without a pickup as down", () => {
		const stuck = health([waiting("boat", DEFAULT_MAX_WAIT_SECONDS)]);
		assert.equal(stuck.stuckWaiting, 1);
		assert.equal(stuck.state, "down");
		assert.equal(boatPoolUsable(stuck, "merge_group"), false);
		assert.equal(boatPoolUsable(stuck, "workflow_dispatch"), false);
		const young = health([waiting("boat", DEFAULT_MAX_WAIT_SECONDS - 1)]);
		assert.equal(young.stuckWaiting, 0);
		assert.equal(young.state, "unproven");
	});
});

describe("a pinned Boat route reads pool health", () => {
	const withOutput = async (event: string, jobs: readonly ApiJob[]) => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-boat-health-"));
		try {
			const output = join(dir, "output");
			writeFileSync(output, "");
			const seen = await routeBoat({
				event,
				jobs,
				token: "token",
				includeOwnRun: true,
				output,
			});
			return { ...seen, output: readFileSync(output, "utf8") };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};

	it("sends a merge group off Boat when two Boat jobs failed as they started", async () => {
		const { decision, asked, output } = await withOutput(
			"merge_group",
			boatDown,
		);
		assert.equal(decision.tier, "github");
		assert.equal(decision.runner, "");
		assert.notEqual(decision.runner, "boat");
		assert.match(decision.reason, /^boat is down /u);
		assert.match(decision.reason, /2 refused at start/u);
		assert.equal(
			decision.reason,
			describePoolHealth(
				"boat",
				poolHealth(
					[
						{
							runId: 7,
							labels: ["boat"],
							createdAtMs: NOW - 910_000,
							startedAtMs: NOW - 900_000,
							finished: true,
							failedAtStartMs: NOW - 895_000,
						},
						{
							runId: 7,
							labels: ["boat"],
							createdAtMs: NOW - 810_000,
							startedAtMs: NOW - 800_000,
							finished: true,
							failedAtStartMs: NOW - 795_000,
						},
					],
					"boat",
					NOW,
					DEFAULT_MAX_WAIT_SECONDS,
				),
			),
		);
		assert.deepEqual(decision.slip, { kind: "unasked", why: "pinned" });
		assert.equal(output, "runner=\ntier=github\nshard_runner=\n");
		assert.ok(asked.some((url) => url.includes("/runs/7/jobs")));
	});

	it("pins Boat when the pool is picking jobs up on time", async () => {
		const { decision, output } = await withOutput("merge_group", boatHealthy);
		assert.deepEqual([decision.tier, decision.runner], ["boat", "boat"]);
		assert.match(decision.reason, /routing is pinned to Boat/u);
		assert.equal(output, "runner=boat\ntier=boat\nshard_runner=boat\n");
	});

	it("keeps a merge group off an unproven or degraded Boat pool", async () => {
		const unproven = await routeBoat({
			event: "merge_group",
			jobs: [],
			token: "token",
			includeOwnRun: true,
		});
		assert.equal(unproven.decision.runner, "");
		assert.match(unproven.decision.reason, /^boat is unproven /u);
		const degraded = await routeBoat({
			event: "merge_group",
			jobs: boatDegraded,
			token: "token",
			includeOwnRun: true,
		});
		assert.equal(degraded.decision.tier, "github");
		assert.equal(degraded.decision.runner, "");
		assert.match(degraded.decision.reason, /^boat is degraded /u);
	});

	it("keeps an unproven Boat pin on workflow_dispatch", async () => {
		const { decision } = await routeBoat({
			event: "workflow_dispatch",
			jobs: [],
			token: "token",
			includeOwnRun: true,
		});
		assert.deepEqual([decision.tier, decision.runner], ["boat", "boat"]);
		const degraded = await routeBoat({
			event: "workflow_dispatch",
			jobs: boatDegraded,
			token: "token",
			includeOwnRun: true,
		});
		assert.deepEqual(
			[degraded.decision.tier, degraded.decision.runner],
			["boat", "boat"],
		);
	});

	it("leaves Boat when the pool is down on a dispatch too", async () => {
		const { decision } = await routeBoat({
			event: "workflow_dispatch",
			jobs: boatDown,
			token: "token",
			includeOwnRun: true,
		});
		assert.equal(decision.tier, "github");
		assert.equal(decision.runner, "");
		assert.match(decision.reason, /^boat is down /u);
	});

	it("sends a merge group off Boat when a Boat job is still waiting past the limit", async () => {
		const { decision } = await routeBoat({
			event: "merge_group",
			jobs: boatStuck,
			token: "token",
			includeOwnRun: true,
		});
		assert.equal(decision.runner, "");
		assert.match(decision.reason, /^boat is down /u);
		assert.match(decision.reason, /1 job\(s\) waiting past the limit/u);
	});

	it("fails closed on a merge group when the queue cannot be read", async () => {
		const thrown = await routeBoat({
			event: "merge_group",
			token: "token",
			includeOwnRun: true,
			fetch: async () => {
				throw new Error("socket hang up");
			},
		});
		assert.equal(thrown.decision.tier, "github");
		assert.equal(thrown.decision.runner, "");
		assert.match(
			thrown.decision.reason,
			/Boat pool health could not be read \(socket hang up\)/u,
		);
		const asked: string[] = [];
		const missing = await routeBoat({
			event: "merge_group",
			includeOwnRun: true,
			fetch: async (url) => {
				asked.push(String(url));
				throw new Error("must not be called");
			},
		});
		assert.equal(missing.decision.runner, "");
		assert.match(
			missing.decision.reason,
			/Boat pool health could not be read \(token is missing\)/u,
		);
		assert.deepEqual(asked, []);
	});

	it("keeps the Boat pin on other events when the queue cannot be read", async () => {
		const { decision } = await routeBoat({
			event: "workflow_dispatch",
			token: "token",
			fetch: async () => {
				throw new Error("socket hang up");
			},
		});
		assert.deepEqual([decision.tier, decision.runner], ["boat", "boat"]);
		assert.match(decision.reason, /routing is pinned to Boat/u);
		assert.doesNotMatch(decision.reason, /could not be read/u);
	});

	it("ignores jobs that are not labelled boat", async () => {
		const { decision } = await routeBoat({
			event: "merge_group",
			jobs: [
				refusedAtStart("hobo", 900),
				refusedAtStart("hobo", 800),
				timely("boat"),
			],
			token: "token",
			includeOwnRun: true,
		});
		assert.deepEqual([decision.tier, decision.runner], ["boat", "boat"]);
		const github = await routeBoat({
			event: "merge_group",
			route: "github",
			jobs: boatDown,
			token: "token",
			fetch: async () => {
				throw new Error("a github pin must not read Boat health");
			},
		});
		assert.deepEqual(
			[github.decision.tier, github.decision.runner],
			["github", "ubuntu-24.04"],
		);
	});

	it("keeps the first route on hobo-trunk when the Boat ask finds two jobs that failed within 60s", async () => {
		const jobs = [timely("hobo-trunk"), ...boatDown];
		const fetchImpl: typeof fetch = async (url) => {
			const path = String(url);
			if (path.includes("/jobs")) return Response.json({ jobs });
			return Response.json({
				workflow_runs: [
					{
						id: 40,
						path: PROBE_WORKFLOW_PATH,
						status: "completed",
						conclusion: "success",
						created_at: at(70),
						updated_at: at(50),
					},
				],
			});
		};
		const env: NodeJS.ProcessEnv = {
			GITHUB_EVENT_NAME: "merge_group",
			GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
			GITHUB_RUN_ID: "7",
			GITHUB_API_URL: "https://api.github.com",
			GITHUB_TOKEN: "token",
			GITHUB_WORKFLOW_REF:
				"Hobo-Labs/HoBo/.github/workflows/hobo-ci.yml@refs/heads/gh-readonly-queue/main",
		};
		const io = {
			routingConfig: COMMITTED,
			now: () => NOW,
			fetch: fetchImpl,
		};
		const first = await printedBy(() => main([], env, io));
		assert.equal(first.tier, "fleet");
		assert.equal(first.runner, "hobo-trunk");
		assert.match(first.reason, /positive pickup evidence/u);
		const second = await printedBy(() =>
			main(["--route", "boat", "--include-own-run", "true"], env, io),
		);
		assert.equal(second.runner, "");
		assert.equal(second.tier, "github");
		assert.notEqual(second.runner, "boat");
		assert.notEqual(second.tier, "boat");
	});
});
