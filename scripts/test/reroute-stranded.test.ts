import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	BACKLOG_STRANDED_AFTER_SECONDS,
	CANCEL_SETTLE_SECONDS,
	MAX_REROUTE_ATTEMPT,
	MAX_REROUTES_PER_SWEEP,
	mayHoldStrandedJobs,
	STRANDED_AFTER_SECONDS,
	SWEPT_WORKFLOW_PATHS,
	type SweptRun,
	strandedRuns,
	sweptLabels,
	sweptRuns,
} from "#hobo/ci-core/stranded-sweep";
import {
	main,
	PROBE_REFRESH_SECONDS,
	probeIsStale,
	SKIPPED_REQUEST_RUN_TITLE,
	SWEEP_WINDOW_SECONDS,
	sweepsThisWindow,
} from "../ci/reroute-stranded.mts";
import {
	ROUTED_WORKFLOW_PATHS,
	type SeenJob,
	seenJobs,
} from "../ci/route-runner.mts";
import { CancellingGitHub } from "./support/stranded-runs.ts";

const NOW = Date.parse("2026-12-01T21:00:00Z");
const COMMITTED = readFileSync(
	join(import.meta.dirname, "../../.hobo/ci.json"),
	"utf8",
);
const run = (id: number, event = "pull_request", attempt = 1): SweptRun => ({
	id,
	event,
	path: ".github/workflows/hobo-ci.yml",
	attempt,
	name: "HoBo CI Fabric",
});
const queued = (label: string, seconds: number, runId = 1): SeenJob => ({
	runId,
	labels: [label],
	createdAtMs: NOW - seconds * 1000,
});
const pickedUp = (label: string, ago: number): SeenJob => ({
	runId: 99,
	labels: [label],
	createdAtMs: NOW - (ago + 5) * 1000,
	startedAtMs: NOW - ago * 1000,
});
const labels = new Set(["hobo", "hobo-arc", "hobo-agent37"]);

describe("finding runs stranded on a pool with no capacity", () => {
	it("sweeps every self-hosted and external label the route job can choose, never GitHub-hosted", () => {
		const swept = sweptLabels(COMMITTED);
		for (const label of ["hobo", "hobo-trunk", "hobo-arc", "hobo-agent37"])
			assert.ok(swept.has(label), [...swept].join(","));
		assert.ok(!swept.has("ubuntu-24.04"));
	});

	it("sweeps the same workflows the route script counts", () => {
		assert.deepEqual([...SWEPT_WORKFLOW_PATHS], [...ROUTED_WORKFLOW_PATHS]);
	});

	it("sweeps nothing without a complete routing policy, and skips disabled integrations", () => {
		assert.equal(sweptLabels(undefined).size, 0);
		assert.equal(sweptLabels("not json").size, 0);
		const routing = {
			labels: { fleet: "Pool", trunk: "trunk", local: "local", github: "gh" },
			externalPools: [{ labels: ["gh", "outside"] }],
		};
		assert.equal(
			sweptLabels(
				JSON.stringify({
					runnerRouting: { labels: { ...routing.labels, github: undefined } },
				}),
			).size,
			0,
		);
		assert.deepEqual(
			[
				...sweptLabels(
					JSON.stringify({
						runnerRouting: routing,
						integrations: [
							{ enabled: true, runsOn: ["on", "ubuntu-24.04"] },
							{ enabled: false, runsOn: ["off"] },
						],
					}),
				),
			],
			["pool", "trunk", "local", "outside", "on"],
		);
	});

	it("sweeps only unfinished routed runs, never the fleet probe", () => {
		const runs = sweptRuns({
			workflow_runs: [
				{
					id: 1,
					path: ".github/workflows/hobo-ci.yml",
					event: "pull_request",
					status: "in_progress",
					run_attempt: 1,
				},
				{
					id: 2,
					path: ".github/workflows/fleet-probe.yml",
					event: "workflow_run",
					status: "queued",
				},
				{
					id: 3,
					path: ".github/workflows/hobo-ci.yml",
					event: "pull_request",
					status: "completed",
				},
				{
					id: 4,
					path: ".github/workflows/docs.yml",
					event: "push",
					status: "queued",
				},
			],
		});
		assert.deepEqual(
			runs.map((swept) => swept.id),
			[1],
		);
	});

	it("reroutes a run whose jobs wait on a label no runner has picked a job up from", () => {
		const stranded = strandedRuns({
			runs: [run(1)],
			jobsByRun: new Map([
				[1, [queued("hobo-arc", STRANDED_AFTER_SECONDS + 60)]],
			]),
			probeJobs: [queued("hobo-arc", 3 * 60 * 60, 7)],
			labels,
			nowMs: NOW,
		});
		assert.deepEqual(
			stranded.map(({ run: swept, label, why }) => [swept.id, label, why]),
			[[1, "hobo-arc", "no-pickup"]],
		);
	});

	it("leaves a run waiting on a label that is still picking jobs up until its backlog is long", () => {
		const progressing = (waited: number) =>
			strandedRuns({
				runs: [run(1)],
				jobsByRun: new Map([
					[1, [queued("hobo-agent37", waited), pickedUp("hobo-agent37", 60)]],
				]),
				probeJobs: [],
				labels,
				nowMs: NOW,
			});
		assert.deepEqual(progressing(STRANDED_AFTER_SECONDS + 60), []);
		assert.deepEqual(
			progressing(BACKLOG_STRANDED_AFTER_SECONDS + 60).map(({ why }) => why),
			["backlog"],
		);
	});

	it("recovers blocked Fabric relays and dynamically sized provider labels", () => {
		for (const label of ["relayrunner", "boat-small", "new-linux-provider"])
			assert.equal(
				strandedRuns({
					runs: [run(1)],
					jobsByRun: new Map([[1, [queued(label, 3600)]]]),
					probeJobs: [],
					labels,
					nowMs: NOW,
				})[0]?.label,
				label,
			);
	});
	it("leaves young waits, GitHub-hosted jobs and merge-group runs alone", () => {
		const stranded = strandedRuns({
			runs: [run(1), run(2), run(3, "merge_group")],
			jobsByRun: new Map([
				[1, [queued("hobo-arc", 60)]],
				[2, [queued("ubuntu-24.04", 3600, 2)]],
				[3, [queued("hobo-arc", 3600, 3)]],
			]),
			probeJobs: [],
			labels,
			nowMs: NOW,
		});
		assert.deepEqual(stranded, []);
	});

	it("reroutes a run whose GitHub-hosted job a self-hosted runner took, at once", () => {
		const taken = (runnerGroup: string, labelsAsked: string[]): SeenJob => ({
			runId: 1,
			labels: labelsAsked,
			createdAtMs: NOW - 70_000,
			startedAtMs: NOW - 60_000,
			runnerGroup,
		});
		const sweep = (jobs: SeenJob[]) =>
			strandedRuns({
				runs: [run(1)],
				jobsByRun: new Map([[1, jobs]]),
				probeJobs: [],
				labels,
				nowMs: NOW,
			}).map(({ label, waitedSeconds, why }) => [label, waitedSeconds, why]);
		assert.deepEqual(sweep([taken("Default", ["ubuntu-24.04"])]), [
			["ubuntu-24.04", 60, "misbound"],
		]);
		assert.deepEqual(sweep([taken("GitHub Actions", ["ubuntu-24.04"])]), []);
		assert.deepEqual(sweep([taken("Default", ["hobo"])]), []);
		assert.deepEqual(sweep([taken("Default", ["depot-ubuntu-24.04"])]), []);
	});

	it("reads the runner group a job ran in from the jobs page", () => {
		const [job] = seenJobs({
			jobs: [
				{
					run_id: 1,
					status: "in_progress",
					labels: ["ubuntu-24.04"],
					created_at: "2026-12-01T20:59:00Z",
					started_at: "2026-12-01T20:59:05Z",
					runner_name: "hobo-local-1796598464",
					runner_group_name: "Default",
				},
			],
		});
		assert.equal(job?.runnerGroup, "Default");
	});
});

describe("the reroute sweep", () => {
	const strandedPage = (attempt = 1) =>
		({
			workflow_runs: [
				{
					id: 11,
					name: "HoBo CI Fabric",
					path: ".github/workflows/hobo-ci.yml",
					event: "pull_request",
					status: "in_progress",
					run_attempt: attempt,
				},
			],
		}) as const;
	const github = (attempt = 1, settlesOn = "/cancel") => {
		const posts: string[] = [];
		let cancelled = false;
		const fetcher: typeof fetch = async (url, init) => {
			const path = String(url).replace(
				"https://api.github.com/repos/Hobo-Labs/HoBo",
				"",
			);
			if (init?.method === "POST") {
				posts.push(path);
				if (path.endsWith(settlesOn)) cancelled = true;
				return new Response(null, { status: 202 });
			}
			if (/^\/actions\/runs\?status=(?:queued|failure|cancelled)&/u.test(path))
				return Response.json({ workflow_runs: [] });
			if (path.startsWith("/actions/runs?status=in_progress"))
				return Response.json(strandedPage(attempt));
			if (path.startsWith("/actions/runs/11/jobs"))
				return Response.json({
					jobs: [
						{
							run_id: 11,
							status: "queued",
							labels: ["hobo-arc"],
							created_at: new Date(
								NOW - (STRANDED_AFTER_SECONDS + 60) * 1000,
							).toISOString(),
						},
					],
				});
			if (path.startsWith("/actions/workflows/"))
				return Response.json({ workflow_runs: [] });
			if (path === "/actions/runs/11")
				return Response.json({
					status: cancelled ? "completed" : "in_progress",
				});
			throw new Error(`unexpected read ${path}`);
		};
		return { posts, fetcher };
	};
	const sweep = async (
		dryRun: string | undefined,
		state: ReturnType<typeof github>,
	) => {
		const lines: string[] = [];
		const env: NodeJS.ProcessEnv = {
			GITHUB_TOKEN: "token",
			GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
		};
		if (dryRun !== undefined) env.REROUTE_STRANDED_DRY_RUN = dryRun;
		const code = await main(env, {
			fetch: state.fetcher,
			now: () => NOW,
			sleep: async () => {},
			log: (line) => lines.push(line),
			config: COMMITTED,
		});
		return { code, lines };
	};

	it("only reports by default", async () => {
		const state = github();
		const { code, lines } = await sweep(undefined, state);
		assert.equal(code, 0);
		assert.deepEqual(state.posts, []);
		assert.ok(lines.some((line) => line.includes('"action":"dry-run"')));
	});

	it("cancels a stranded run and re-runs all of it so the route job chooses again", async () => {
		const state = github();
		const { code, lines } = await sweep("false", state);
		assert.equal(code, 0);
		assert.deepEqual(state.posts, [
			"/actions/runs/11/cancel",
			"/actions/runs/11/rerun",
		]);
		assert.ok(
			lines.some(
				(line) =>
					line.startsWith("::warning title=hobo-ci-reroute::") &&
					line.includes('"runner":"hobo-arc"') &&
					line.includes('"action":"rerouted"'),
			),
			lines.join("\n"),
		);
	});

	it("re-runs a stranded run after a force-cancel instead of leaving it cancelled", async () => {
		const state = github(1, "/force-cancel");
		const { code, lines } = await sweep("false", state);
		assert.equal(code, 0);
		assert.deepEqual(state.posts, [
			"/actions/runs/11/cancel",
			"/actions/runs/11/force-cancel",
			"/actions/runs/11/rerun",
		]);
		assert.ok(
			lines.some((line) =>
				line.includes('"action":"rerouted-after-force-cancel"'),
			),
			lines.join("\n"),
		);
	});

	it("stops rerouting a run that has already been re-run too often", async () => {
		const state = github(MAX_REROUTE_ATTEMPT);
		const { lines } = await sweep("false", state);
		assert.deepEqual(state.posts, []);
		assert.ok(
			lines.some((line) => line.includes('"action":"left-for-attempt-limit"')),
		);
	});
});

describe("a run the sweep cancelled but could not re-run", () => {
	const WINDOW_MS = SWEEP_WINDOW_SECONDS * 1000;

	it("is re-run by the next sweep after GitHub refuses the first re-run", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		const run = github.add();
		github.refusals.push(502);
		assert.equal(await github.sweep(), 1);
		assert.deepEqual(github.actions, [
			`${run.id} no-pickup rerun-answered-502`,
		]);
		assert.equal(run.conclusion, "cancelled");
		github.nowMs += WINDOW_MS;
		assert.equal(await github.sweep(), 0);
		assert.deepEqual(github.actions, [`${run.id} interrupted rerouted`]);
		assert.equal(run.attempt, 2);
	});

	it("is re-run by the next sweep when the cancel settles after the sweep stops waiting", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		const run = github.add();
		github.settles = "never";
		assert.equal(await github.sweep(), 1);
		assert.deepEqual(github.actions, [
			`${run.id} no-pickup cancel-did-not-settle`,
		]);
		github.cancel(run);
		github.nowMs += WINDOW_MS;
		assert.equal(await github.sweep(), 0);
		assert.deepEqual(github.reruns, [run.id]);
	});

	it("is reported without failing the sweep once GitHub refuses it for good", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		const run = github.add();
		github.refusals.push(403, 403);
		assert.equal(await github.sweep(), 1);
		github.nowMs += WINDOW_MS;
		assert.equal(await github.sweep(), 0);
		assert.deepEqual(github.actions, [
			`${run.id} interrupted rerun-answered-403`,
		]);
	});

	it("waits for another unfinished run on its branch and is re-run once that ends", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		const run = github.add();
		github.cancel(run);
		const other = github.add({
			branch: run.branch,
			createdAtMs: NOW,
			jobs: [
				{
					labels: ["ubuntu-24.04"],
					runner: { name: "GitHub Actions 1", group: "GitHub Actions" },
				},
			],
		});
		for (let window = 0; window < 20; window += 1) {
			assert.equal(await github.sweep(), 0);
			assert.deepEqual(github.actions, [
				`${run.id} interrupted held-for-unfinished-run`,
			]);
			github.nowMs += WINDOW_MS;
		}
		other.status = "completed";
		other.conclusion = "success";
		assert.equal(await github.sweep(), 0);
		assert.deepEqual(github.reruns, [run.id]);
	});

	it("re-runs one of two cancelled runs on a branch and holds the other", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		const first = github.add({ branch: "main" });
		const second = github.add({ branch: "main" });
		github.cancel(first);
		github.cancel(second);
		await github.sweep();
		assert.deepEqual(github.actions, [
			`${first.id} interrupted rerouted`,
			`${second.id} interrupted held-for-unfinished-run`,
		]);
	});

	it("stays cancelled when a person cancelled it, no job was stranded, or its attempts are used up", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		github.cancel(github.add(), "octocat");
		github.cancel(github.add(), "another-app[bot]");
		github.cancel(github.add({ createdAtMs: NOW - 60_000 }));
		github.cancel(github.add({ jobs: [{ labels: ["ubuntu-24.04"] }] }));
		github.cancel(github.add({ attempt: MAX_REROUTE_ATTEMPT }));
		github.cancel(github.add({ event: "merge_group" }));
		github.cancel(github.add({ path: ".github/workflows/docs.yml" }));
		assert.equal(await github.sweep(), 0);
		assert.deepEqual(github.actions, []);
		assert.deepEqual(github.posts, []);
	});

	it("is re-run although it was created hours before the window", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		const run = github.add({ createdAtMs: NOW - 12 * 60 * 60 * 1000 });
		github.refusals.push(502);
		await github.sweep();
		github.nowMs += WINDOW_MS;
		assert.equal(await github.sweep(), 0);
		assert.deepEqual(github.reruns, [run.id, run.id]);
	});

	it("is not taken for replaced by a pull request from another fork's branch of the same name", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		const run = github.add({ event: "pull_request", branch: "patch-1" });
		github.cancel(run);
		github.add({
			event: "pull_request",
			branch: "patch-1",
			headRepositoryId: 2,
			createdAtMs: NOW,
		});
		assert.equal(await github.sweep(), 0);
		assert.deepEqual(github.reruns, [run.id]);
	});

	it("stays on the held list through a sweep that cannot read the routing policy", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		const run = github.add();
		github.cancel(run);
		const other = github.add({
			branch: run.branch,
			createdAtMs: NOW,
			jobs: [],
		});
		assert.equal(await github.sweep(), 0);
		github.config = undefined;
		for (let window = 0; window < 3; window += 1) {
			github.nowMs += WINDOW_MS;
			assert.equal(await github.sweep(), 0);
		}
		github.config = COMMITTED;
		other.status = "completed";
		github.nowMs += WINDOW_MS;
		assert.equal(await github.sweep(), 0);
		assert.deepEqual(github.reruns, [run.id]);
	});

	it("warns when the cancelled runs GitHub lists do not reach back far enough", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		for (let index = 0; index < 300; index += 1)
			github.cancel(github.add({ jobs: [], createdAtMs: NOW }), "octocat");
		await github.sweep();
		assert.equal(github.warnings.length, 1);
		assert.match(github.warnings[0] ?? "", /300 cancelled push runs/u);
	});

	it("costs no jobs read when a newer run replaced it", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		const old = github.add({ event: "pull_request", branch: "feature" });
		github.cancel(old);
		github.add({ event: "pull_request", branch: "feature", createdAtMs: NOW });
		assert.equal(await github.sweep(), 0);
		assert.ok(
			!github.reads.some((path) => path.startsWith(`/actions/runs/${old.id}`)),
		);
	});
});

describe("sweeping several stranded runs at once", () => {
	it("waits for every cancelled run together", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		for (let index = 0; index < MAX_REROUTES_PER_SWEEP; index += 1)
			github.add();
		github.settles = "force-cancel";
		assert.equal(await github.sweep(), 0);
		assert.equal(github.reruns.length, MAX_REROUTES_PER_SWEEP);
		assert.ok(github.nowMs - NOW < 2 * CANCEL_SETTLE_SECONDS * 1000);
	});

	it("still re-runs the others when a request for one fails", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		const [bad, good] = [github.add(), github.add()];
		github.onPost = (path) => {
			if (path === `/actions/runs/${bad.id}/cancel`)
				throw new TypeError("fetch failed");
		};
		assert.equal(await github.sweep(), 1);
		assert.deepEqual(github.reruns, [good.id]);
	});

	it("does not cancel again a run another sweep re-ran or that finished since it was listed", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		const [rerun, finished] = [github.add(), github.add()];
		github.onRead = (path) => {
			if (path === `/actions/runs/${rerun.id}`) rerun.attempt = 2;
			if (path === `/actions/runs/${finished.id}`) {
				finished.status = "completed";
				finished.conclusion = "success";
			}
		};
		assert.equal(await github.sweep(), 0);
		assert.deepEqual(github.posts, []);
		assert.deepEqual([...github.actions].sort(), [
			`${rerun.id} no-pickup rerouted-elsewhere`,
			`${finished.id} no-pickup finished-first`,
		]);
	});

	it("counts a re-run another sweep made first as done", async () => {
		const github = new CancellingGitHub(COMMITTED, NOW);
		const run = github.add();
		github.onPost = (path) => {
			if (!path.endsWith("/rerun")) return;
			run.attempt = 2;
			run.status = "queued";
			run.conclusion = null;
		};
		assert.equal(await github.sweep(), 0);
		assert.deepEqual(github.actions, [
			`${run.id} no-pickup rerouted-elsewhere`,
		]);
	});
});

describe("refreshing provider-ledger evidence without GitHub's schedule", () => {
	const probePage = (agoSeconds: number) => ({
		workflow_runs: [
			{ id: 1, created_at: new Date(NOW - agoSeconds * 1000).toISOString() },
		],
	});

	it("calls the probe stale when its newest run is older than the refresh interval, or there is none", () => {
		assert.equal(probeIsStale(probePage(60), NOW), false);
		assert.equal(probeIsStale(probePage(PROBE_REFRESH_SECONDS + 1), NOW), true);
		assert.equal(probeIsStale({ workflow_runs: [] }, NOW), true);
		assert.equal(probeIsStale(null, NOW), true);
	});

	it("stops at a spent allowance and says so, and still fails outright on a missing permission", async () => {
		const answering = async (message: string) => {
			const lines: string[] = [];
			let calls = 0;
			const code = await main(
				{ GITHUB_TOKEN: "token", GITHUB_REPOSITORY: "Hobo-Labs/HoBo" },
				{
					fetch: async () => {
						calls += 1;
						return Response.json(
							{ message },
							{
								status: 403,
								headers: {
									"x-ratelimit-limit": "15000",
									"x-ratelimit-remaining": "0",
									"x-ratelimit-reset": String(NOW / 1000),
								},
							},
						);
					},
					now: () => NOW,
					sleep: async () => {},
					log: (line) => lines.push(line),
					config: COMMITTED,
				},
			);
			return { code, calls, lines };
		};
		const spent = await answering("API rate limit exceeded for installation.");
		assert.equal(spent.code, 1);
		assert.equal(spent.calls, 1);
		assert.match(
			spent.lines[0] ?? "",
			/^::error title=hobo-ci-recovery-throttled::reroute-stranded: .*allowance of 15000 requests an hour is spent until .*next pass covers its window/u,
		);
		assert.match(
			spent.lines[1] ?? "",
			/^::notice title=hobo-ci-github-allowance::\{.*"limit":15000,"remaining":0/u,
		);
		await assert.rejects(
			answering("Resource not accessible by integration"),
			/answered 403$/u,
		);
	});

	it("retries a read that answers 502 or drops, with growing waits, and gives up after the bound", async () => {
		const waits: number[] = [];
		let calls = 0;
		const io = (answer: (call: number) => Response) => ({
			fetch: async () => answer(++calls),
			now: () => NOW,
			sleep: async (seconds: number) => {
				waits.push(seconds);
			},
			log: () => {},
			config: COMMITTED,
		});
		const env = { GITHUB_TOKEN: "token", GITHUB_REPOSITORY: "Hobo-Labs/HoBo" };
		const code = await main(
			env,
			io((call) => {
				if (call === 1) throw new TypeError("fetch failed");
				if (call === 2) return new Response(null, { status: 502 });
				return Response.json({ workflow_runs: [] });
			}),
		);
		assert.equal(code, 0);
		assert.deepEqual(waits.slice(0, 2), [1, 2]);
		waits.length = 0;
		calls = 0;
		await assert.rejects(
			main(
				env,
				io(() => new Response(null, { status: 502 })),
			),
			/answered 502/u,
		);
		assert.deepEqual(waits, [1, 2, 4]);
		waits.length = 0;
		calls = 0;
		await assert.rejects(
			main(
				env,
				io(() => new Response(null, { status: 404 })),
			),
			/answered 404/u,
		);
		assert.deepEqual(waits, []);
	});

	const ledgerPage = (agoSeconds: number) => ({
		workflow_runs: [
			{
				status: "completed",
				conclusion: "success",
				created_at: new Date(NOW - agoSeconds * 1000).toISOString(),
			},
		],
	});

	const sweepWithProbe = async (agoSeconds: number, ledgerAgoSeconds = 60) => {
		const posts: { path: string; body: string | undefined }[] = [];
		await main(
			{
				GITHUB_TOKEN: "token",
				GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
				REROUTE_STRANDED_DRY_RUN: "false",
				REROUTE_STRANDED_PROBE_REF: "main",
			},
			{
				fetch: async (url, init) => {
					const path = String(url).replace(
						"https://api.github.com/repos/Hobo-Labs/HoBo",
						"",
					);
					if (init?.method === "POST") {
						posts.push({
							path,
							body: init.body
								? await new Response(init.body).text()
								: undefined,
						});
						return new Response(null, { status: 204 });
					}
					if (path.startsWith("/actions/workflows/fleet-probe.yml/runs"))
						return Response.json(probePage(agoSeconds));
					if (path.startsWith("/actions/workflows/provider-ledger.yml/runs"))
						return Response.json(ledgerPage(ledgerAgoSeconds));
					if (path.includes("/jobs")) return Response.json({ jobs: [] });
					return Response.json({ workflow_runs: [] });
				},
				now: () => NOW,
				sleep: async () => {},
				log: () => {},
				config: COMMITTED,
			},
		);
		return posts;
	};

	it("never dispatches a fleet-probe workflow", async () => {
		const posts = await sweepWithProbe(PROBE_REFRESH_SECONDS + 60);
		assert.equal(
			posts.some((post) => post.path.includes("fleet-probe.yml")),
			false,
		);
	});

	it("dispatches nothing while ledger and routing evidence are fresh", async () => {
		assert.deepEqual(await sweepWithProbe(60), []);
	});

	it("dispatches the provider ledger when its last successful run is past the refresh age", async () => {
		assert.deepEqual(await sweepWithProbe(60, 51 * 60), [
			{
				path: "/actions/workflows/provider-ledger.yml/dispatches",
				body: JSON.stringify({ ref: "main" }),
			},
		]);
	});
});

describe("keeping the sweep inside the shared GITHUB_TOKEN budget", () => {
	const at = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();
	const windowStart =
		Math.floor(NOW / (SWEEP_WINDOW_SECONDS * 1000)) *
		SWEEP_WINDOW_SECONDS *
		1000;
	const inWindow = (seconds: number) =>
		new Date(windowStart + seconds * 1000).toISOString();

	it("skips a sweep after an earlier run succeeded in the same window", () => {
		const page = {
			workflow_runs: [
				{ id: 30, created_at: inWindow(200), conclusion: null },
				{ id: 20, created_at: inWindow(100), conclusion: "cancelled" },
				{ id: 10, created_at: inWindow(10), conclusion: "success" },
			],
		};
		assert.equal(sweepsThisWindow(page, 10), true);
		assert.equal(sweepsThisWindow(page, 20), false);
		assert.equal(sweepsThisWindow(page, 30), false);
		const withoutFirst = {
			workflow_runs: page.workflow_runs.filter((run) => run.id !== 10),
		};
		assert.equal(sweepsThisWindow(withoutFirst, 30), true);
	});

	it("sweeps when earlier runs in the window have not succeeded", () => {
		const page = {
			workflow_runs: [
				{ id: 40, created_at: inWindow(200), conclusion: null },
				{ id: 30, created_at: inWindow(100), conclusion: "failure" },
				{ id: 20, created_at: inWindow(50), conclusion: "timed_out" },
				{ id: 10, created_at: inWindow(10), conclusion: null },
			],
		};
		assert.equal(sweepsThisWindow(page, 40), true);
	});

	it("allows the first eligible run to sweep after an earlier skipped Fabric request", () => {
		const earlier = { id: 1, created_at: inWindow(1), conclusion: "success" };
		const later = { id: 2, created_at: inWindow(2) };
		assert.equal(
			sweepsThisWindow({ workflow_runs: [later, earlier] }, 2),
			false,
		);
		assert.equal(
			sweepsThisWindow(
				{
					workflow_runs: [
						later,
						{ ...earlier, display_title: SKIPPED_REQUEST_RUN_TITLE },
					],
				},
				2,
			),
			true,
		);
	});

	it("sweeps in a new window and when it cannot find its own run", () => {
		const page = {
			workflow_runs: [
				{ id: 2, created_at: inWindow(SWEEP_WINDOW_SECONDS + 1) },
				{ id: 1, created_at: inWindow(1), conclusion: "success" },
			],
		};
		assert.equal(sweepsThisWindow(page, 2), true);
		assert.equal(sweepsThisWindow(page, 3), true);
		assert.equal(sweepsThisWindow(null, 3), true);
	});

	it("reads no jobs while every reroutable run is younger than the stranding threshold", () => {
		const young = { ...run(1), startedAtMs: NOW - 60_000 };
		const old = {
			...run(2),
			startedAtMs: NOW - (STRANDED_AFTER_SECONDS + 1) * 1000,
		};
		const oldMergeGroup = { ...old, id: 3, event: "merge_group" };
		assert.equal(mayHoldStrandedJobs([young], NOW), false);
		assert.equal(mayHoldStrandedJobs([young, oldMergeGroup], NOW), false);
		assert.equal(mayHoldStrandedJobs([young, old], NOW), true);
		assert.equal(mayHoldStrandedJobs([run(4)], NOW), true);
		assert.equal(
			sweptRuns({
				workflow_runs: [
					{
						id: 5,
						path: ".github/workflows/hobo-ci.yml",
						event: "push",
						status: "queued",
						run_started_at: at(-30),
					},
				],
			})[0]?.startedAtMs,
			NOW - 30_000,
		);
	});

	type RunsPage = {
		workflow_runs: { id: number; created_at: string; conclusion?: string }[];
	};
	const reads = async (env: NodeJS.ProcessEnv, gatePage: RunsPage) => {
		const paths: string[] = [];
		const lines: string[] = [];
		await main(
			{
				GITHUB_TOKEN: "token",
				GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
				GITHUB_RUN_ID: "30",
				REROUTE_STRANDED_GATE_WORKFLOW: "merge-queue-reaper.yml",
				...env,
			},
			{
				fetch: async (url) => {
					const path = String(url).replace(
						"https://api.github.com/repos/Hobo-Labs/HoBo",
						"",
					);
					paths.push(path);
					if (path.startsWith("/actions/workflows/merge-queue-reaper.yml"))
						return Response.json(gatePage);
					if (path.startsWith("/actions/runs?status="))
						return Response.json({
							workflow_runs: [
								{
									id: 11,
									path: ".github/workflows/hobo-ci.yml",
									event: "pull_request",
									status: "in_progress",
									run_started_at: at(-60),
								},
							],
						});
					return Response.json({ workflow_runs: [], jobs: [] });
				},
				now: () => NOW,
				sleep: async () => {},
				log: (line) => lines.push(line),
				config: COMMITTED,
			},
		);
		return { paths, lines };
	};
	const gatePage = {
		workflow_runs: [
			{ id: 30, created_at: inWindow(200) },
			{ id: 10, created_at: inWindow(10), conclusion: "success" },
		],
	};

	it("stops after one read when an earlier workflow_run event already sweeps the window", async () => {
		const { paths, lines } = await reads(
			{ GITHUB_EVENT_NAME: "workflow_run" },
			gatePage,
		);
		assert.deepEqual(paths, [
			"/actions/workflows/merge-queue-reaper.yml/runs?event=workflow_run&per_page=30",
		]);
		assert.ok(lines.some((line) => line.includes("successful run covered")));
	});

	it("always sweeps a scheduled or dispatched run, reading the last sweep's jobs page but none for young runs", async () => {
		const { paths } = await reads({ GITHUB_EVENT_NAME: "schedule" }, gatePage);
		assert.ok(
			!paths.some((path) => path.endsWith("?event=workflow_run&per_page=30")),
		);
		assert.ok(paths.some((path) => path.startsWith("/actions/runs?status=")));
		assert.deepEqual(
			paths.filter((path) => path.includes("/jobs")),
			["/actions/runs/10/jobs?filter=latest"],
		);
	});
});
