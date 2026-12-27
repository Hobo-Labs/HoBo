import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it, mock } from "node:test";
import {
	asList,
	asObject,
	asText,
	type JsonObject,
} from "../ci/attestation.mts";
import { conditionHolds, substituteExpressions } from "../ci/attested-jobs.mts";
import {
	coldBuildProjects,
	pricingPushRequired,
} from "../ci/pricing-check.mts";
import {
	chooseFabricPlan,
	distributionCost,
	HOSTED_RUNNERS,
	independentPricingGroups,
	keepsSplit,
	packByMeasuredTime,
	partQueueSeconds,
	passedWorkspaceSuites,
	scopeLanes,
	validateReceipt,
	validateWorker,
	validationGroups,
	validationPart,
	verifyAssignments,
	yieldsToMergeGroups,
} from "../ci/validation-pool.mts";
import {
	activeJobs,
	activeMergeGroups,
	plannerTiming,
} from "../ci/workflow.mts";
import { readsLiveTree } from "../lib/live-tree.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";
import { withFields } from "./support/json-overlay.ts";

readsLiveTree("**/package.json");

const workflow = workflowDocument(
	readFileSync(
		new URL("../../.github/workflows/hobo-ci.yml", import.meta.url),
		"utf8",
	),
);

describe("HoBo CI Fabric concurrency", () => {
	it("queues main pushes and cancels stale PR or merge-group runs for the same ref", () => {
		assert.deepEqual(asObject(workflow.concurrency), {
			group:
				"${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}",
			"cancel-in-progress":
				"${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' }}",
		});
	});

	it("gives merge groups 40 minutes and keeps the separate PR validation budget", () => {
		const validate = asObject(asObject(workflow.jobs)?.validate);
		assert.equal(
			validate?.["timeout-minutes"],
			"${{ github.event_name == 'merge_group' && 40 || github.event_name == 'pull_request' && 90 || 40 }}",
		);
	});

	it("uses workflow-level concurrency for the validation and reporting jobs", () => {
		const jobs = asObject(workflow.jobs);
		assert.ok(jobs?.validate);
		assert.equal(
			asObject(asObject(jobs["relay-validate-parts"])?.with)?.cpus,
			4,
		);
		assert.equal(
			asObject(asObject(jobs["relay-validate"])?.with)?.cpus,
			undefined,
		);
		assert.equal(jobs["relay-validation-evidence"], undefined);
		assert.equal(jobs["validation-evidence"], undefined);
		const evidence = asObject(jobs["required-checks"]);
		assert.deepEqual(evidence?.needs, [
			"validate",
			"validate-direct",
			"validate-retry",
			"validate-parts",
			"validate-docker",
		]);
		const condition = String(asObject(evidence?.env)?.HOBO_CI_EVIDENCE);
		for (const clause of [
			/needs\.validate\.outputs\.docker-lanes == '' \|\| needs\.validate-docker\.result == 'success'/u,
			/needs\.validate\.outputs\.groups != ''/u,
			/needs\.validate\.outputs\.worker-evidence != 'true'/u,
			/needs\.validate-parts\.result == 'success'/u,
			/github\.event\.pull_request\.head\.repo\.full_name == github\.repository/u,
		])
			assert.match(condition, clause);
		const steps = asList(evidence?.steps)?.map(asObject) ?? [];
		const checkout = steps[0];
		assert.match(String(checkout?.uses), /^actions\/checkout@[0-9a-f]{40}$/u);
		assert.equal(asObject(checkout?.with)?.ref, undefined);
		assert.equal(steps[1]?.uses, "./.github/actions/ci-runner-preflight");
		const preflight = workflowDocument(
			readFileSync(
				new URL(
					"../../.github/actions/ci-runner-preflight/action.yml",
					import.meta.url,
				),
				"utf8",
			),
		);
		const probes = asList(asObject(preflight.runs)?.steps)?.map(asObject) ?? [];
		assert.ok(
			probes.length > 0 &&
				probes.every((step) => step?.uses === undefined && asText(step?.run)),
		);
		assert.ok(
			probes.some((step) =>
				asText(step?.run)?.includes("install-pinned-sjq.sh"),
			),
		);
		const paths = String(asObject(checkout?.with)?.["sparse-checkout"])
			.trim()
			.split("\n");
		for (const path of [
			".mise/locks",
			".github/actions",
			"scripts",
			"packages/internal/providers/ci/gh-actions",
		])
			assert.ok(paths.includes(path), path);
		assert.deepEqual(evidence?.permissions, {
			actions: "read",
			contents: "read",
		});
		assert.ok(jobs["required-checks"]);
		assert.ok(!jobs["pr-sidecar"]);
	});
});

describe("GitHub-hosted runners a pull request may hold", () => {
	const model = readFileSync(
		new URL(
			"../../.agents/skills/verify-ci-queue-recovery/models/RunnerShare.cfg",
			import.meta.url,
		),
		"utf8",
	);
	const modelled = (name: string) =>
		new RegExp(`^ {4}${name} = (.+)$`, "mu").exec(model)?.[1];
	const parts = validationGroups([
		...Array.from({ length: 8 }, (_, i) => `workspace-tests:${i}/8`),
		"pricing-gate:0/2",
		"pricing-gate:1/2",
		...readdirSync(new URL("../ci/lanes/", import.meta.url))
			.filter((name) => name.endsWith(".json"))
			.map((name) => name.slice(0, -".json".length))
			.filter((id) => id !== "workspace-tests" && id !== "pricing-gate"),
	]).map((_, part) => part);
	const withoutPullRequestsOnHostedRunners = new Set([
		"lint-cache-seed",
		"validate-direct",
	]);

	type Placement = Readonly<{
		event?: string;
		runner?: string;
		runId?: number;
		runNumber?: number;
	}>;
	const groupOf = (
		job: JsonObject,
		number: number,
		part: number,
		{
			event = "pull_request",
			runner = "ubuntu-latest",
			runId = 1,
			runNumber = 32_000,
		}: Placement,
	) =>
		substituteExpressions(
			asText(asObject(job.concurrency)?.group) ?? "",
			(path) => {
				if (/^needs\.[\w-]+\.outputs\.runner$/u.test(path)) return runner;
				const value = new Map<string, string | number>([
					["github.event_name", event],
					["github.event.pull_request.number", number],
					["github.run_id", runId],
					["github.run_number", runNumber],
					["matrix.part", part],
				]).get(path);
				if (value === undefined) throw new Error(`no value for ${path}`);
				return value;
			},
		);
	const running = (document: JsonObject): [string, JsonObject][] =>
		Object.entries(asObject(document.jobs) ?? {}).flatMap(([id, entry]) => {
			const job = asObject(entry);
			return job?.["runs-on"] === undefined ||
				withoutPullRequestsOnHostedRunners.has(id)
				? []
				: [[id, job] as [string, JsonObject]];
		});
	const uncapped = (document: JsonObject) =>
		running(document).flatMap(([id, job]) =>
			asObject(job.concurrency)?.queue === "max" &&
			groupOf(job, 7773, 0, {}).startsWith("hosted-pull-request-")
				? []
				: [id],
		);
	const groups = (placement: Placement) =>
		new Set(
			running(workflow).flatMap(([, job]) =>
				Array.from({ length: 200 }, (_, number) =>
					parts.map((part) =>
						groupOf(job, 7700 + number, part, {
							runNumber: 32_000 + number,
							...placement,
						}),
					),
				).flat(),
			),
		);

	it("holds every pull request job to the slots the model proves safe", () => {
		assert.deepEqual(uncapped(workflow), []);
		assert.equal(String(groups({}).size), modelled("PullRequestSlots"));
		assert.equal(String(HOSTED_RUNNERS), modelled("Runners"));
		assert.equal(String(parts.length), modelled("Parts"));
	});

	it("reports each job once it stops queueing for a slot", () => {
		for (const [id, job] of running(workflow))
			for (const concurrency of [
				undefined,
				{ ...asObject(job.concurrency), queue: "single" },
			]) {
				const jobs = {
					...asObject(workflow.jobs),
					[id]: { ...job, concurrency },
				};
				assert.deepEqual(
					uncapped(JSON.parse(JSON.stringify({ ...workflow, jobs }))),
					[id],
				);
			}
	});

	it("gives ten runs in a row ten slots, whatever pull requests they are for", () => {
		const slots = (job: JsonObject) =>
			new Set(
				Array.from({ length: 10 }, (_, run) =>
					groupOf(job, 7773, 0, { runNumber: 32_005 + run }),
				),
			).size;
		for (const id of ["validate", "validate-docker", "validate-retry"]) {
			const job = asObject(asObject(workflow.jobs)?.[id]);
			assert.ok(job);
			assert.equal(slots(job), 10, id);
			assert.equal(
				groupOf(job, 7773, 0, { runNumber: 32_005, runId: 1 }),
				groupOf(job, 7773, 0, { runNumber: 32_005, runId: 2 }),
			);
			const byPullRequest = JSON.parse(
				JSON.stringify(job).replaceAll(
					"github.run_number",
					"github.event.pull_request.number",
				),
			);
			assert.equal(slots(byPullRequest), 1, id);
		}
	});

	it("never makes a merge group, a push or a job on another pool wait for a slot", () => {
		for (const event of ["merge_group", "push"])
			assert.ok(
				[...groups({ event })].every(
					(group) => !group.startsWith("hosted-pull-request-"),
				),
			);
		const otherRun = groups({ event: "merge_group", runId: 2 });
		assert.ok(
			[...groups({ event: "merge_group", runId: 1 })].every(
				(group) => !otherRun.has(group),
			),
		);
		for (const id of ["validate", "validate-parts"]) {
			const job = asObject(asObject(workflow.jobs)?.[id]);
			assert.ok(job);
			assert.doesNotMatch(
				groupOf(job, 7773, 0, { runner: "blacksmith-2vcpu-ubuntu-2404" }),
				/^hosted-pull-request-/u,
			);
		}
	});

	it("gives each part of a merge group its own group", () => {
		const job = asObject(asObject(workflow.jobs)?.["validate-parts"]);
		assert.ok(job);
		assert.equal(
			new Set(
				parts.map((part) => groupOf(job, 0, part, { event: "merge_group" })),
			).size,
			parts.length,
		);
	});

	it("starts at most the modelled monitors for a pull request run, one at a time each", () => {
		const directory = new URL("../../.github/workflows/", import.meta.url);
		const monitors = readdirSync(directory).flatMap((name) => {
			if (!name.endsWith(".yml")) return [];
			const document = workflowDocument(
				readFileSync(new URL(name, directory), "utf8"),
			);
			const on = asObject(document.on);
			assert.ok(name === "hobo-ci.yml" || on?.pull_request === undefined, name);
			const trigger = asObject(on?.workflow_run);
			if (!trigger || asList(trigger.branches)?.includes("main")) return [];
			return Object.entries(asObject(document.jobs) ?? {}).flatMap(
				([id, entry]) => {
					const job = asObject(entry) ?? {};
					const starts = conditionHolds(asText(job.if), (path) => {
						const value = new Map([
							["github.event_name", "workflow_run"],
							["github.event.action", "completed"],
							["github.event.workflow_run.event", "pull_request"],
							["github.event.workflow_run.head_branch", "claude/topic"],
						]).get(path);
						if (value === undefined) throw new Error(`no value for ${path}`);
						return value;
					});
					if (!starts) return [];
					const group = asText(asObject(job.concurrency)?.group);
					assert.ok(group && !group.includes("${{"), `${name}: ${id}`);
					return [id];
				},
			);
		});
		assert.equal(
			`{${monitors.map((id) => `"${id}"`).join(", ")}}`,
			modelled("Monitors"),
		);
	});
});

describe("Broad verification", () => {
	const shards = Array.from({ length: 8 }, (_, i) => `workspace-tests:${i}/8`);
	it("assigns whole shards and lanes exactly once and leaves short routes alone", () => {
		const ids = [
			...shards,
			"pr-affected",
			"pr-gate-validation",
			"pricing-gate:1/2",
			"pricing-gate:0/2",
			"data-live",
			"secret-scan",
		];
		const groups = validationGroups(ids);
		const four = Array.from({ length: 4 }, (_, i) => `workspace-tests:${i}/4`);
		assert.deepEqual(validationGroups(four), [
			[four[0], four[3]],
			[four[1], four[2]],
		]);
		assert.deepEqual(groups.flat().sort(), ids.sort());
		const combined = validationGroups([...ids, "cloudflare-workerd"]);
		assert.deepEqual(
			combined.find((group) => group.includes("cloudflare-workerd")),
			["cloudflare-workerd", "pricing-gate:0/2"],
		);
		assert.deepEqual(
			combined.find((group) => group.includes("pricing-gate:1/2")),
			["pricing-gate:1/2"],
		);
		assert.deepEqual(
			combined.flat().sort(),
			[...ids, "cloudflare-workerd"].sort(),
		);
		assert.deepEqual(
			validationGroups(["workspace-tests:0/1", "pr-affected"]),
			[],
		);
		const focused = [
			"workspace-tests:0/1",
			"pricing-gate:0/2",
			"pricing-gate:1/2",
			"data-live",
			"pr-affected",
		];
		assert.deepEqual(validationGroups(focused), [
			[focused[0]],
			[focused[2]],
			[focused[1]],
			[focused[3], focused[4]],
		]);
		assert.deepEqual(validationGroups(focused.slice(0, 3)), [
			[focused[0]],
			[focused[2]],
			[focused[1]],
		]);
		assert.deepEqual(validationGroups(focused.slice(0, 2)), []);
		assert.deepEqual(validationGroups(focused.slice(1, 3)), []);
		assert.deepEqual(
			validationGroups(focused.filter((id) => id !== "data-live")),
			[[focused[0], focused[4]], [focused[2]], [focused[1]]],
		);
		assert.throws(() => validationGroups([...ids, "pr-affected"]));
		assert.throws(() =>
			validationGroups([...shards.slice(0, 7), "workspace-tests:7/9"]),
		);
	});
	it("separates slow AWS work only when it repays dispatch and keeps every check", () => {
		const work = [
			"workspace-tests:0/1",
			"pr-affected",
			"pr-gate-validation",
			"pr-offpath",
			"release-integration:0/1",
		];
		assert.deepEqual(
			validationGroups([...work, "cloudflare-workerd", "cloudflare-container"]),
			[],
		);
		assert.deepEqual(
			validationGroups(["workspace-tests:0/1", "aws-emulator"]),
			[],
		);
		for (const extra of [
			[],
			[
				"data-live",
				"cloudflare-container",
				"cloudflare-workerd",
				"release-contract",
			],
		]) {
			const planned = [...work, "aws-emulator", ...extra];
			const groups = validationGroups(planned);
			assert.equal(groups.length, 3);
			assert.deepEqual(groups.flat().sort(), [...planned].sort());
			const cost = distributionCost(planned, groups);
			assert.ok(cost.distributed + 20 <= cost.local);
		}
	});
	it("charges for distribution before splitting the serial pricing and six-shard queue paths", () => {
		const pricing = ["pricing-gate:0/2", "pricing-gate:1/2"];
		const six = Array.from({ length: 6 }, (_, i) => `workspace-tests:${i}/6`);
		const checks = ["pr-gate-validation", "release-integration:0/1"];
		assert.deepEqual(validationGroups(pricing), []);
		assert.equal(validationGroups(six).length, 3);
		for (const planned of [
			[...pricing, "aws-emulator", "data-live", ...checks],
			[...six, ...checks],
		]) {
			const groups = validationGroups(planned);
			assert.equal(groups.length, 4);
			assert.deepEqual(groups.flat().sort(), [...planned].sort());
			const cost = distributionCost(planned, groups);
			assert.ok(cost.local - cost.distributed >= 20);
			groups.forEach((group, i) => {
				assert.ok(group.length);
				assert.deepEqual(
					validationPart(planned, {
						HOBO_CI_GROUPS: JSON.stringify(groups),
						HOBO_CI_PART: String(i),
					}),
					group,
				);
			});
		}
	});
	it("keeps a split only while the measured planner queue wait leaves it faster", () => {
		assert.equal(partQueueSeconds(0), 120);
		assert.equal(partQueueSeconds(90), 480);
		assert.equal(partQueueSeconds(600), 900);
		const six = Array.from({ length: 6 }, (_, i) => `workspace-tests:${i}/6`);
		const eight = Array.from({ length: 8 }, (_, i) => `workspace-tests:${i}/8`);
		const pricing = [
			"pricing-gate:0/2",
			"pricing-gate:1/2",
			"aws-emulator",
			"cloudflare-workerd",
			"cloudflare-container",
		];
		const tail = ["pr-affected", "data-live", "pr-gate-validation"];
		for (const planned of [
			[...six, ...tail],
			[...eight, ...tail],
			[...eight, ...pricing, ...tail],
		]) {
			const groups = validationGroups(planned);
			assert.ok(groups.length > 1);
			assert.equal(keepsSplit(planned, groups, false, undefined), true);
			assert.equal(keepsSplit(planned, groups, false, 0), true);
			assert.equal(keepsSplit(planned, groups, false, 600), false);
		}
		const sixGroups = validationGroups([...six, ...tail]);
		assert.equal(keepsSplit([...six, ...tail], sixGroups, false, 120), false);
		const pricingPlan = [...eight, ...pricing, ...tail];
		assert.equal(
			keepsSplit(pricingPlan, validationGroups(pricingPlan), false, 120),
			true,
		);
	});
	it("keeps pull-request validation on one runner while merge groups need runners", () => {
		assert.equal(yieldsToMergeGroups("pull_request", 1), true);
		assert.equal(yieldsToMergeGroups("pull_request", undefined), true);
		assert.equal(yieldsToMergeGroups("pull_request", 0), false);
		assert.equal(yieldsToMergeGroups("merge_group", 3), false);
		assert.equal(yieldsToMergeGroups("merge_group", undefined), false);
		for (const [groups, activeJobs, yields] of [
			[1, 7, false],
			[1, 8, true],
			[1, undefined, true],
			[undefined, 0, true],
			[0, 20, false],
		] as const)
			assert.equal(
				yieldsToMergeGroups("pull_request", groups, { activeJobs, groups: 8 }),
				yields,
			);
		for (const yields of [true, false])
			assert.equal(
				chooseFabricPlan({
					event: "pull_request",
					yields,
					planned: shards,
					groups: validationGroups(shards),
					docker: [],
					wholeWorkspace: true,
					workerEvidence: false,
					timing: { queueSeconds: 0, elapsedSeconds: 60 },
				}).split,
				!yields,
			);
	});
	it("fits a merge group into the queue deadline whenever some plan would", () => {
		const checks = [
			"actions-lock",
			"secret-scan",
			"pr-gate-validation",
			"pr-affected",
			"pr-offpath",
			"release-integration:0/1",
		];
		const incident = [
			...shards,
			"pricing-gate:0/2",
			"pricing-gate:1/2",
			"cloudflare-workerd",
			"release-contract",
			"artifact-trust",
			...checks,
		];
		const dockerLanes = [
			"aws-emulator",
			"cloudflare-container",
			"data-live",
			"fleet-enrollment-strict-store",
			"kv-live",
			"pinned-images-docker",
		];
		const recorded = [
			{
				runs: "51496480652 on one runner, 51490070415 split",
				planned: incident,
				wholeWorkspace: true,
				localJob: 2213,
				slowestPart: 638,
				docker: dockerLanes,
				dockerJob: 516,
			},
			{
				runs: "51490070415 without its Docker lanes",
				planned: incident,
				wholeWorkspace: true,
				localJob: 2213,
				slowestPart: 638,
				docker: [],
				dockerJob: 0,
			},
			{
				runs: "51496589144 on one runner, 51496088850 split",
				planned: [...shards, ...checks],
				wholeWorkspace: false,
				localJob: 631,
				slowestPart: 344,
				docker: [],
				dockerJob: 0,
			},
			{
				runs: "51499731022 and 51500908918 with Docker lanes",
				planned: [...shards, ...checks],
				wholeWorkspace: false,
				localJob: 631,
				slowestPart: 344,
				docker: ["aws-emulator", "data-live", "fleet-enrollment-strict-store"],
				dockerJob: 386,
			},
		];
		const deadline = 45 * 60;
		const reporting = 300;
		type Case = (typeof recorded)[number] & {
			queueSeconds: number;
			elapsedSeconds: number;
		};
		const choose = (run: Case) =>
			chooseFabricPlan({
				event: "merge_group",
				yields: false,
				planned: run.planned,
				groups: validationGroups(run.planned),
				docker: run.docker,
				wholeWorkspace: run.wholeWorkspace,
				workerEvidence: false,
				timing: run,
			}).split;
		const beforeTheDeadlineWasAnInput = (run: Case) =>
			keepsSplit(
				run.planned,
				validationGroups(run.planned),
				false,
				run.queueSeconds,
			);
		const finish = (run: Case, split: boolean, wait: number) =>
			run.elapsedSeconds +
			(split
				? wait + Math.max(run.slowestPart, run.dockerJob)
				: run.localJob +
					(run.dockerJob ? run.queueSeconds + run.dockerJob : 0)) +
			reporting;
		const misses = (choice: (run: Case) => boolean) => {
			const missed: Case[] = [];
			for (const plan of recorded)
				for (let queueSeconds = 0; queueSeconds <= 1800; queueSeconds += 30)
					for (let planning = 15; planning <= 135; planning += 60) {
						const run = {
							...plan,
							queueSeconds,
							elapsedSeconds: queueSeconds + planning,
						};
						const split = choice(run);
						for (const wait of [7, 290, 893, 1025]) {
							const reachable = [true, false].some(
								(split) => finish(run, split, 1025) <= deadline,
							);
							if (reachable && finish(run, split, wait) > deadline)
								missed.push(run);
						}
					}
			return missed;
		};
		assert.deepEqual(misses(choose), []);
		const old = misses(beforeTheDeadlineWasAnInput);
		assert.ok(old.length > 0);
		const [wholePlan, , scopedPlan] = recorded;
		assert.ok(wholePlan && scopedPlan);
		const evicted = {
			...wholePlan,
			queueSeconds: 249,
			elapsedSeconds: 299,
		};
		assert.equal(beforeTheDeadlineWasAnInput(evicted), false);
		assert.ok(finish(evicted, false, 0) > deadline);
		assert.equal(choose(evicted), true);
		assert.ok(finish(evicted, true, 1025) <= deadline);
		const focused = { ...scopedPlan, queueSeconds: 249, elapsedSeconds: 299 };
		assert.equal(choose(focused), false);
	});
	it("chooses the faster plan and reports the miss when neither fits the deadline", () => {
		const choose = (planned: readonly string[], wholeWorkspace: boolean) =>
			chooseFabricPlan({
				event: "merge_group",
				yields: false,
				planned,
				groups: validationGroups(planned),
				docker: [],
				wholeWorkspace,
				workerEvidence: false,
				timing: { queueSeconds: 2200, elapsedSeconds: 2260 },
			});
		const heavy = choose([...shards, "pr-affected"], true);
		const light = choose([...shards, "pr-affected"], false);
		for (const { split, deadline } of [heavy, light]) {
			assert.ok(deadline);
			assert.equal(deadline.fits, false);
			assert.equal(split, deadline.distributed < deadline.local);
		}
		assert.deepEqual([heavy.split, light.split], [true, false]);
	});
	it("measures the time the merge queue has already spent from the run's first job", async () => {
		const saved = { ...process.env };
		const realFetch = globalThis.fetch;
		const job = (
			created_at: string,
			started_at: string,
			runner_name: string,
		) => ({
			created_at,
			started_at,
			runner_name,
			status: runner_name === "planner" ? "in_progress" : "completed",
		});
		const jobs = [
			job("2026-12-24T03:00:36Z", "2026-12-24T03:00:41Z", "relay"),
			job("2026-12-24T03:00:43Z", "2026-12-24T03:04:52Z", "planner"),
		];
		mock.timers.enable({
			apis: ["Date"],
			now: Date.parse("2026-12-24T03:05:35Z"),
		});
		try {
			Object.assign(process.env, {
				GITHUB_TOKEN: "token",
				GITHUB_API_URL: "https://api.example",
				GITHUB_REPOSITORY: "owner/repo",
				GITHUB_RUN_ID: "1",
				GITHUB_RUN_ATTEMPT: "1",
				RUNNER_NAME: "planner",
			});
			globalThis.fetch = (async () =>
				new Response(JSON.stringify({ jobs }))) as typeof fetch;
			assert.deepEqual(await plannerTiming(), {
				queueSeconds: 249,
				elapsedSeconds: 299,
			});
			process.env.RUNNER_NAME = "another";
			assert.equal(await plannerTiming(), undefined);
		} finally {
			mock.timers.reset();
			globalThis.fetch = realFetch;
			process.env = saved;
		}
	});
	it("counts queued and running merge groups and reports an unreadable queue as unknown", async () => {
		const saved = { ...process.env };
		const realFetch = globalThis.fetch;
		const requested: string[] = [];
		const answer = (
			counts: { queued?: number; in_progress?: number },
			ok = true,
		) => {
			globalThis.fetch = (async (url: string | URL) => {
				requested.push(String(url));
				const status = new URL(String(url)).searchParams.get("status");
				const count = status === "queued" ? counts.queued : counts.in_progress;
				return new Response(JSON.stringify({ total_count: count }), {
					status: ok ? 200 : 403,
				});
			}) as typeof fetch;
		};
		try {
			Object.assign(process.env, {
				GITHUB_TOKEN: "token",
				GITHUB_API_URL: "https://api.example",
				GITHUB_REPOSITORY: "owner/repo",
			});
			answer({ queued: 2, in_progress: 3 });
			assert.equal(await activeMergeGroups(), 5);
			assert.deepEqual(requested.sort(), [
				"https://api.example/repos/owner/repo/actions/runs?event=merge_group&status=in_progress&per_page=1",
				"https://api.example/repos/owner/repo/actions/runs?event=merge_group&status=queued&per_page=1",
			]);
			answer({ queued: 0, in_progress: 0 });
			assert.equal(await activeMergeGroups(), 0);
			answer({ queued: 0 });
			assert.equal(await activeMergeGroups(), undefined);
			answer({ queued: 0, in_progress: 0 }, false);
			assert.equal(await activeMergeGroups(), undefined);
			globalThis.fetch = (async () => {
				throw new Error("offline");
			}) as typeof fetch;
			assert.equal(await activeMergeGroups(), undefined);
			process.env.GITHUB_REPOSITORY = "";
			assert.equal(await activeMergeGroups(), undefined);
		} finally {
			globalThis.fetch = realFetch;
			process.env = saved;
		}
	});
	it("counts unfinished jobs across active runs and reports a full page as unknown", async () => {
		const saved = { ...process.env };
		const realFetch = globalThis.fetch;
		let requests = 0;
		const answer = (
			unlisted: number,
			ok = true,
			running: readonly number[] = [1, 2],
		) => {
			globalThis.fetch = (async (input: string | URL) => {
				const url = new URL(String(input));
				const id = /runs\/(\d+)\/jobs$/u.exec(url.pathname)?.[1];
				requests += 1;
				const statuses =
					id === "1" ? ["completed", "in_progress"] : ["queued", "waiting"];
				const ids = url.searchParams.get("status") === "queued" ? [2] : running;
				return new Response(
					JSON.stringify(
						id
							? {
									total_count: statuses.length,
									jobs: statuses.map((status) => ({ status })),
								}
							: {
									total_count: ids.length + unlisted,
									workflow_runs: ids.map((run) => ({ id: run })),
								},
					),
					{ status: ok ? 200 : 403 },
				);
			}) as typeof fetch;
		};
		try {
			Object.assign(process.env, {
				GITHUB_TOKEN: "token",
				GITHUB_API_URL: "https://api.example",
				GITHUB_REPOSITORY: "owner/repo",
			});
			answer(0);
			assert.equal(await activeJobs(), 3);
			answer(1);
			assert.equal(await activeJobs(), 5);
			for (let running = 0; running <= 12; running++) {
				requests = 0;
				answer(
					0,
					true,
					Array.from({ length: running }, (_, run) => run + 1),
				);
				const counted = (await activeJobs()) !== undefined;
				assert.equal(counted, running < 6, `${running} running runs`);
				assert.ok(requests <= 8, `${running} running runs: ${requests} reads`);
			}
			answer(0, false);
			assert.equal(await activeJobs(), undefined);
		} finally {
			globalThis.fetch = realFetch;
			process.env = saved;
		}
	});
	it("separates pricing from emulators on four shards without adding a worker", () => {
		const four = Array.from({ length: 4 }, (_, i) => `workspace-tests:${i}/4`);
		const emulators = [
			"aws-emulator",
			"cloudflare-workerd",
			"cloudflare-container",
		];
		const shared = [
			...four,
			"pricing-gate:1/2",
			"pricing-gate:0/2",
			...emulators,
			"pr-gate-validation",
		];
		const groups = validationGroups([...shared, "pr-affected"]);
		assert.deepEqual(groups.slice(2), [
			["pricing-gate:1/2"],
			["pr-affected", ...emulators],
			["pricing-gate:0/2"],
			["pr-gate-validation"],
		]);
		assert.deepEqual(validationGroups(shared).slice(2), [
			["pricing-gate:1/2"],
			emulators,
			["pricing-gate:0/2"],
			["pr-gate-validation"],
		]);
	});
	it("keeps AWS off pricing without adding another worker to broad affected plans", () => {
		const planned = [
			...shards,
			"pr-affected",
			"aws-emulator",
			"cloudflare-container",
			"pricing-gate:0/2",
			"pricing-gate:1/2",
			"pr-gate-validation",
			"data-live",
			"pr-offpath",
			"release-integration:0/1",
		];
		const groups = validationGroups(planned);
		assert.equal(groups.length, 8);
		assert.deepEqual(groups.flat().sort(), [...planned].sort());
		assert.deepEqual(
			groups.find((group) => group.includes("aws-emulator")),
			["pr-affected", "aws-emulator"],
		);
		assert.deepEqual(
			groups.find((group) => group.includes("pricing-gate:0/2")),
			[
				"cloudflare-container",
				"pricing-gate:0/2",
				"pr-offpath",
				"release-integration:0/1",
			],
		);
	});
	it("shares short builds when live databases and impact validation compete for the same worker", () => {
		const builds = ["pr-offpath", "release-integration:0/1"];
		const pricing = ["cloudflare-workerd", "pricing-gate:0/2"];
		const lanes = [
			...shards,
			"pricing-gate:1/2",
			"pr-affected",
			...pricing,
			...builds,
			"pr-gate-validation",
			"data-live",
		];
		const groups = validationGroups(lanes);
		assert.deepEqual(groups.flat().sort(), [...lanes].sort());
		assert.equal(groups.length, 8);
		assert.deepEqual(groups.at(-2), [...pricing, ...builds]);
		assert.deepEqual(groups.at(-1), ["pr-gate-validation", "data-live"]);
		for (const absent of [
			"data-live",
			"pr-gate-validation",
			"pricing-gate:1/2",
			"cloudflare-workerd",
		]) {
			const reduced = validationGroups(lanes.filter((id) => id !== absent));
			for (const build of builds) assert.ok(reduced.at(-1)?.includes(build));
		}
	});
	it("packs the affected and live-database groups by measured lane time", () => {
		const six = Array.from({ length: 6 }, (_, i) => `workspace-tests:${i}/6`);
		const residual = [
			"secret-scan",
			"actions-lock",
			"data-live",
			"pr-gate-validation",
			"pr-offpath",
			"release-integration:0/1",
		];
		for (const workspace of [six, shards]) {
			const planned = [...workspace, "pr-affected", ...residual];
			const groups = validationGroups(planned);
			assert.deepEqual(groups.flat().sort(), [...planned].sort());
			assert.deepEqual(groups.slice(-2), [
				["release-integration:0/1", "pr-affected", "pr-gate-validation"],
				["data-live", "pr-offpath", "actions-lock", "secret-scan"],
			]);
			for (const [i, group] of groups.entries())
				assert.deepEqual(
					validationPart(planned, {
						HOBO_CI_GROUPS: JSON.stringify(groups),
						HOBO_CI_PART: String(i),
					}),
					group,
				);
		}
		const unmeasured = [
			...six,
			"pr-affected",
			...residual,
			"scripts-tests:0/1",
		];
		assert.deepEqual(validationGroups(unmeasured).slice(-2), [
			["pr-affected"],
			[...residual, "scripts-tests:0/1"],
		]);
		assert.deepEqual(packByMeasuredTime(["pr-affected", "data-live"]), [
			["data-live"],
			["pr-affected"],
		]);
	});
	it("gives the Docker job exactly the planned Docker lanes and every other job the rest", () => {
		const planned = [
			"pr-affected",
			"data-live",
			"aws-emulator",
			"pricing-gate:0/2",
		];
		const docker = ["data-live", "aws-emulator"];
		const only = {
			HOBO_CI_DOCKER: "only",
			HOBO_CI_DOCKER_LANES: JSON.stringify(docker),
		};
		assert.deepEqual(scopeLanes(planned, only), docker);
		assert.deepEqual(scopeLanes(planned, { HOBO_CI_DOCKER: "exclude" }), [
			"pr-affected",
			"pricing-gate:0/2",
		]);
		assert.deepEqual(scopeLanes(planned, { HOBO_CI_DOCKER: "all" }), planned);
		for (const lanes of ["", "[]", '["data-live"]', '{"data-live":1}'])
			assert.throws(() =>
				scopeLanes(planned, { ...only, HOBO_CI_DOCKER_LANES: lanes }),
			);
		assert.throws(() => scopeLanes(["pr-affected"], only));
		assert.throws(
			() =>
				scopeLanes(planned, {
					...only,
					HOBO_CI_DOCKER_LANES: ` ${JSON.stringify(docker)} `,
				}),
			/HOBO_CI_DOCKER_LANES is invalid/u,
		);
	});
	it("uses the same verified partition for install and execution, including group zero", () => {
		const planned = [...shards, "pr-affected"];
		const groups = validationGroups(planned);
		const env = { HOBO_CI_GROUPS: JSON.stringify(groups), HOBO_CI_PART: "0" };
		assert.deepEqual(validationPart(planned, env), groups[0]);
		assert.equal(validationPart(planned, {}), undefined);
		for (const part of ["", "00", "-1", "99"])
			assert.throws(() =>
				validationPart(planned, { ...env, HOBO_CI_PART: part }),
			);
		assert.throws(() => validationPart(shards, env));
	});

	it("keeps the collector unless both pricing shards and the gate are independent", () => {
		const gate = [
			"actions-lock",
			"pr-affected",
			"pr-gate-validation",
			"secret-scan",
		];
		const parts = [["pricing-gate:1/2"], ["pricing-gate:0/2"]];
		const groups = validationGroups([...parts.flat(), ...gate]);
		assert.ok(independentPricingGroups(groups));
		for (const indexes of ["", "[0,1]", "[0,1,1]", "[1,2]"]) {
			assert.throws(() =>
				validationPart(groups.flat(), {
					HOBO_CI_GROUPS: JSON.stringify(groups),
					HOBO_CI_PART: "1",
					HOBO_CI_INDEXES: indexes,
					HOBO_CI_WORKER_EVIDENCE: "true",
				}),
			);
		}
		for (const extra of [
			"unknown",
			"workspace-tests:0/1",
			"pr-affected",
			"release-integration:0/1",
		]) {
			assert.equal(
				independentPricingGroups([...parts, [...gate, extra]]),
				false,
			);
		}
		assert.equal(independentPricingGroups([...parts, ["secret-scan"]]), false);
		assert.equal(
			independentPricingGroups([...parts, gate, ["data-live"]]),
			false,
		);
		assert.equal(
			independentPricingGroups([
				["pricing-gate:0/2"],
				["pricing-gate:0/2"],
				gate,
			]),
			false,
		);
	});
	it("rejects missing, duplicate, failed and unrelated evidence", () => {
		const [a, b] = [
			{ id: "a", status: "passed" },
			{ id: "b", status: "passed" },
		] as const;
		for (const bad of [
			[a],
			[a, a],
			[a, { ...b, status: "failed" }],
			[a, { ...b, id: "c" }],
		])
			assert.throws(() => validateReceipt(["a", "b"], bad));
		assert.deepEqual(validateReceipt(["a", "b"], [b, a]), [b, a]);
		for (const id of ["workspace-tests:0/8", "pricing-gate:1/2"])
			assert.throws(() =>
				validateReceipt([id], [{ id, status: "not-needed" }]),
			);
		verifyAssignments(["@hobo/a"], ["@hobo/a", "@hobo/b"]);
		assert.throws(() => verifyAssignments(["@hobo/a"], ["@hobo/b"]));
	});
	it("refuses conflicting results for one workspace lane", () => {
		const group = ["workspace-tests:0/1"];
		const passed = { id: "workspace-tests:0/1", status: "passed" };
		assert.deepEqual(
			passedWorkspaceSuites(group, [passed, { ...passed }], ["@hobo/a"]),
			["@hobo/a"],
		);
		assert.throws(
			() =>
				passedWorkspaceSuites(
					group,
					[{ id: "workspace-tests:0/1", status: "failed" }, passed],
					["@hobo/a"],
				),
			{ name: "DuplicateKeyConflict" },
		);
	});
	it("counts workspace suites from mixed groups only when workspace lanes passed", () => {
		const mixed = ["workspace-tests:0/1", "pr-affected"];
		const suites = ["@hobo/a"];
		for (const other of ["passed", "not-needed"]) {
			const passed = passedWorkspaceSuites(
				mixed,
				[
					{ id: "workspace-tests:0/1", status: "passed" },
					{ id: "pr-affected", status: other },
				],
				suites,
			);
			assert.deepEqual(passed, suites);
			verifyAssignments(suites, passed);
		}
		assert.deepEqual(
			passedWorkspaceSuites(
				["pr-affected", "workspace-tests:0/1"],
				[
					{ id: "pr-affected", status: "passed" },
					{ id: "workspace-tests:0/1", status: "passed" },
				],
				suites,
			),
			suites,
		);
		const failed = passedWorkspaceSuites(
			mixed,
			[
				{ id: "workspace-tests:0/1", status: "failed" },
				{ id: "pr-affected", status: "passed" },
			],
			suites,
		);
		assert.deepEqual(failed, []);
		assert.throws(
			() => verifyAssignments(suites, failed),
			/Missing completed workspace suite/u,
		);
		assert.deepEqual(
			passedWorkspaceSuites(
				mixed,
				[{ id: "pr-affected", status: "passed" }],
				suites,
			),
			[],
		);
		assert.throws(
			() =>
				verifyAssignments(
					suites,
					passedWorkspaceSuites(
						mixed,
						[
							{ id: "workspace-tests:0/1", status: "passed" },
							{ id: "pr-affected", status: "passed" },
						],
						["@hobo/b"],
					),
				),
			/Missing completed workspace suite/u,
		);
		assert.deepEqual(
			passedWorkspaceSuites(
				["pr-affected"],
				[{ id: "pr-affected", status: "passed" }],
				suites,
			),
			[],
		);
	});
	it("rejects malformed suite names and mismatched status codes before giving credit", () => {
		const workspace = {
			id: "workspace-tests:0/1",
			status: "passed",
			code: 0,
		} as const;
		const affected = { id: "pr-affected", status: "passed", code: 0 } as const;
		const offpath = {
			id: "pr-offpath",
			status: "not-needed",
			code: 78,
		} as const;
		const suites = ["@hobo/site"];
		const mixed = [workspace.id, affected.id, offpath.id];
		const results = [offpath, workspace, affected];
		const evidence = validateWorker(mixed, results, suites, suites);
		verifyAssignments(evidence.claimed, evidence.passed);
		assert.deepEqual(evidence.results, results);
		for (const worker of [
			validateWorker([affected.id], [affected], suites, suites),
			validateWorker(mixed, results, [], suites),
		])
			assert.throws(() => verifyAssignments(worker.claimed, worker.passed));
		for (const bad of [
			{ ...workspace, code: 1 },
			{ ...workspace, status: "not-needed", code: 78 },
			{ ...workspace, status: "failed", code: 1 },
		] as const)
			assert.throws(() =>
				validateWorker(mixed, [bad, affected, offpath], suites, suites),
			);
		for (const bad of ["@hobo/site", [1], ["@hobo/site/partial"]]) {
			assert.throws(() => validateWorker(mixed, results, bad, suites));
			assert.throws(() => validateWorker(mixed, results, suites, bad));
		}
	});
	it("retains Turbo when a build is cached or there is a non-build edge", () => {
		const build = {
			task: "build",
			taskId: "@hobo/a#build",
			dependencies: [],
			cache: { status: "MISS" },
		};
		const test = {
			...build,
			task: "test",
			taskId: "@hobo/a#test",
			dependencies: [build.taskId],
		};
		assert.deepEqual(coldBuildProjects([build, test]), ["@hobo/a"]);
		assert.deepEqual(
			coldBuildProjects([{ ...build, cache: { status: "HIT" } }, test]),
			[],
		);
		assert.deepEqual(
			coldBuildProjects([build, { ...test, dependencies: ["b#check"] }]),
			[],
		);
	});
});

it("skips disconnected pricing work only for proven main changes", () => {
	const before = (path: string) => readFileSync(path, "utf8");
	const config = "packages/internal/providers/cloud/aws-yard/vitest.config.ts";
	assert.equal(pricingPushRequired([config], before), false);
	assert.equal(pricingPushRequired([config, "vitest.config.ts"], before), true);
	const cli = "apps/cli/package.json";
	assert.equal(
		pricingPushRequired([cli], (path) =>
			JSON.stringify(
				withFields(JSON.parse(before(path)), { description: "old" }),
			),
		),
		false,
	);
	assert.equal(
		pricingPushRequired(
			["packages/internal/core/commands/src/agent-docs/generate.ts"],
			before,
		),
		false,
	);
	for (const changed of [
		null,
		[],
		[cli, "packages/internal/core/kernel/src/index.ts"],
		[cli, "pnpm-lock.yaml"],
		["packages/internal/economics/pricing/package.json"],
		["packages/missing/package.json"],
		["pnpm-workspace.yaml"],
	])
		assert.equal(pricingPushRequired(changed, before), true);
	assert.equal(
		pricingPushRequired([cli], (path) =>
			JSON.stringify(
				withFields(JSON.parse(before(path)), { dependencies: {} }),
			),
		),
		true,
	);
	assert.equal(
		pricingPushRequired([cli], () => "broken"),
		true,
	);
});
