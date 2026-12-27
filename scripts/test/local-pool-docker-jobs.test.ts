import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { relayRunsOn } from "../checks/lint-actions.ts";
import { asList, asObject, asText } from "../ci/attestation.mts";
import {
	conditionHolds,
	evaluateExpression,
	expressionText,
} from "../ci/attested-jobs.mts";
import { LANE_DIR, type Lane, loadLanes } from "../ci/ci-lanes.mts";
import { JOB_MATCHERS, jobEligible } from "../ci/pool-routing.mts";
import {
	dockerRuns,
	excludedDockerRuns,
	scopeLanes,
} from "../ci/validation-pool.mts";
import { readsLiveTree } from "../lib/live-tree.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

readsLiveTree(
	"packages/internal/providers/ci/gh-actions/deploy/ci-runner/**/*.sh",
);

const ROOT = join(import.meta.dirname, "../..");
const WORKFLOWS = join(ROOT, ".github/workflows");
const NEEDS_DOCKER =
	/\bdocker (?:login|pull|push|build|buildx|image|manifest|run|tag|info|load|save)\b|docker\.sock|docker\/(?:setup-buildx|login|build-push)-action|ensure-ci-worker-image\.mts|testcontainers/iu;
const LOCAL_ACTION = /\.github\/actions\/([\w-]+)/gu;
const SHELL_SCRIPT =
	/(?:^|[\s"'])((?:scripts|packages|\.github)\/[\w./-]+\.sh)\b/gmu;

const DOCKER_OPTIONAL = {
	"lanes#dev-cold-loop-gate":
		"without the worker image it isolates the network with sudo unshare --net instead of docker run",
} satisfies Readonly<Record<string, string>>;

const DOCKER_GUARDED_ACTIONS = {
	"ci-runner-preflight":
		"prunes images only when /var/run/docker.sock exists, so it passes on a Docker-less runner",
} satisfies Readonly<Record<string, string>>;

type WorkflowJob = Readonly<{
	workflow: string;
	id: string;
	name: string;
	runsOn: string;
	body: string;
	mintsToken: boolean;
	relayInputs?: RelayInputs | undefined;
}>;

function workflowGrantsToken(text: string): boolean {
	if (/^permissions: write-all\b/mu.test(text)) return true;
	const permissions = /^permissions:\n((?: {2}.+\n)+)/mu.exec(text)?.[1] ?? "";
	return /^ {2}(?:attestations|id-token): write\b/mu.test(permissions);
}

function jobsOf(workflow: string, text: string): WorkflowJob[] {
	const jobs = text.split(/^jobs:\n/mu)[1] ?? "";
	const inherited = workflowGrantsToken(text);
	return jobs
		.split(/^(?= {2}[\w-]+:\n)/mu)
		.map((block) => {
			const id = /^ {2}([\w-]+):\n/u.exec(block)?.[1] ?? "";
			const name = /^ {4}name: (.+)$/mu.exec(block)?.[1]?.trim() ?? id;
			const inline = /^ {4}runs-on: (.+)$/mu.exec(block)?.[1]?.trim();
			const listed = /^ {4}runs-on:\n((?: {6}- .+\n)+)/mu
				.exec(block)?.[1]
				?.split("\n")
				.map((line) => line.replace(/^ {6}- /u, "").trim())
				.filter((line) => line !== "")
				.join(", ");
			const ownPermissions = /^ {4}permissions:/mu.test(block);
			const mintsToken =
				/^ {6}(?:attestations|id-token): write\b/mu.test(block) ||
				/^ {4}permissions: write-all\b/mu.test(block) ||
				(inherited && !ownPermissions);
			return {
				workflow,
				id,
				name,
				runsOn: inline ?? listed ?? "",
				body: block,
				mintsToken,
			};
		})
		.filter((job) => job.id !== "");
}

function relayOf(job: WorkflowJob): string | undefined {
	const relay = /^\$\{\{ needs\.(relay-[\w-]+)\.outputs\.runner \}\}$/u.exec(
		job.runsOn,
	)?.[1];
	return relay !== undefined && job.runsOn === relayRunsOn(relay)
		? relay
		: undefined;
}

function hostedRelayImage(relay: WorkflowJob | undefined): string | undefined {
	if (relay === undefined || !/^ {4}uses: relayrunner\//mu.test(relay.body))
		return undefined;
	return /^ {6}github: (ubuntu-[\w.-]+)$/mu.exec(relay.body)?.[1];
}

function expanded(text: string, seen = new Set<string>()): string {
	const parts = [text];
	for (const [, action] of text.matchAll(LOCAL_ACTION)) {
		const key = `action:${action}`;
		if (
			action === undefined ||
			seen.has(key) ||
			Object.hasOwn(DOCKER_GUARDED_ACTIONS, action)
		)
			continue;
		seen.add(key);
		const dir = join(ROOT, ".github/actions", action);
		const file = ["action.yml", "action.yaml"]
			.map((name) => join(dir, name))
			.find((path) => existsSync(path));
		if (file) parts.push(expanded(readFileSync(file, "utf8"), seen));
	}
	for (const [, script] of text.matchAll(SHELL_SCRIPT)) {
		const key = `script:${script}`;
		if (script === undefined || seen.has(key)) continue;
		seen.add(key);
		const path = join(ROOT, script);
		if (existsSync(path))
			parts.push(expanded(readFileSync(path, "utf8"), seen));
	}
	return parts.join("\n");
}

function mayQueueOnHostedLabel(runsOn: string): boolean {
	return runsOn.includes("ubuntu-") || runsOn.includes("outputs.runner");
}

const workflowJobs: readonly WorkflowJob[] = readdirSync(WORKFLOWS)
	.filter((file) => /\.ya?ml$/u.test(file))
	.flatMap((file) => jobsOf(file, readFileSync(join(WORKFLOWS, file), "utf8")));
const laneHost = workflowJobs.find(
	(job) => job.workflow === "hobo-ci.yml" && job.id === "validate",
);
assert.ok(laneHost, "hobo-ci.yml runs no validate job");
type RelayInputs = Readonly<Record<string, string>>;
type Placement = Readonly<{ job: string; request: RelayInputs }>;

const VALIDATION_EVENTS = ["pull_request", "merge_group"];
const VALIDATION_JOBS = [
	"validate",
	"validate-parts",
	"validate-docker",
	"validate-direct",
	"validate-retry",
];
const BOX_LABELS = new Set<string>(JOB_MATCHERS.local.labelsAny);
const fabricText = readFileSync(join(WORKFLOWS, "hobo-ci.yml"), "utf8");
const parsedJobs = new Map<string, ReturnType<typeof asObject>>();

function fabricJob(workflow: string, id: string) {
	let jobs = parsedJobs.get(workflow);
	if (jobs === undefined) {
		jobs = asObject(workflowDocument(workflow).jobs);
		parsedJobs.set(workflow, jobs);
	}
	return asObject(jobs?.[id]);
}

function relayInputs(workflow: string, relay: string): RelayInputs {
	const job = fabricJob(workflow, relay);
	return Object.fromEntries(
		Object.entries(asObject(job?.with) ?? {}).map(([key, value]) => [
			key,
			asText(value) ?? String(value),
		]),
	);
}

function jobRequest(workflow: string, id: string): RelayInputs {
	const runsOn = asText(fabricJob(workflow, id)?.["runs-on"]) ?? "";
	const relay = /^\$\{\{ needs\.(relay-[\w-]+)\.outputs\.runner \}\}$/u.exec(
		runsOn,
	)?.[1];
	if (relay !== undefined && fabricJob(workflow, relay) !== undefined)
		return relayInputs(workflow, relay);
	return Object.fromEntries([
		[/^ubuntu-[\w.-]+$/u.test(runsOn) ? "github" : "runs-on", runsOn],
	]);
}

function checkEnv(
	workflow: string,
	id: string,
	docker: readonly string[],
	event: string,
	environment: string,
): NodeJS.ProcessEnv {
	const check = (asList(fabricJob(workflow, id)?.steps) ?? [])
		.map((step) => asObject(step))
		.find((step) => step?.id === "check");
	const env = asObject(check?.env) ?? {};
	const lookup = (path: string) => {
		if (path === "github.job") return id;
		if (path === "github.event_name") return event;
		if (path === "runner.environment") return environment;
		if (path === "needs.validate.outputs.docker-lanes")
			return docker.length ? JSON.stringify(docker) : "";
		return null;
	};
	const value = (name: string) => {
		const source = asText(env[name]);
		if (source === undefined) return undefined;
		const expression = /^\$\{\{([\s\S]*)\}\}$/u.exec(source.trim())?.[1];
		return expression === undefined
			? source
			: expressionText(evaluateExpression(expression, lookup));
	};
	return {
		HOBO_CI_DOCKER: value("HOBO_CI_DOCKER"),
		HOBO_CI_DOCKER_LANES: value("HOBO_CI_DOCKER_LANES"),
	};
}

function placements(
	planned: readonly string[],
	workflow = fabricText,
): Map<string, Placement[]> {
	const docker = dockerRuns(planned);
	const placed = new Map<string, Placement[]>();
	for (const job of VALIDATION_JOBS) {
		const request = jobRequest(workflow, job);
		const env = checkEnv(
			workflow,
			job,
			docker,
			"pull_request",
			boxSafe(request) ? "github-hosted" : "self-hosted",
		);
		if (env.HOBO_CI_DOCKER === "only" && !docker.length) continue;
		for (const run of scopeLanes(planned, env))
			placed.set(run, [...(placed.get(run) ?? []), { job, request }]);
	}
	return placed;
}

function boxSafe(request: RelayInputs): boolean {
	const keys = Object.keys(request);
	return (
		keys.length === 1 &&
		keys[0] === "github" &&
		request.github !== undefined &&
		!BOX_LABELS.has(request.github)
	);
}

function validationRun(lane: Lane): string | undefined {
	if (!lane.events.some((event) => VALIDATION_EVENTS.includes(event)))
		return undefined;
	return lane.shards === undefined ? lane.id : `${lane.id}:0/${lane.shards}`;
}

const lanes = loadLanes(join(ROOT, LANE_DIR));
const dockerValidationRuns = lanes
	.filter((lane) => lane.needs.docker)
	.flatMap((lane) => validationRun(lane) ?? []);
const BROAD_PLAN = [
	...Array.from({ length: 8 }, (_, i) => `workspace-tests:${i}/8`),
	"pricing-gate:0/2",
	"pricing-gate:1/2",
	"aws-emulator",
	"cloudflare-workerd",
	"cloudflare-container",
	"pr-affected",
	"pr-gate-validation",
	"data-live",
	"pr-offpath",
	"release-integration:0/1",
];
const dockerPlans: readonly (readonly string[])[] = [
	...dockerValidationRuns.map((run) => [run]),
	...dockerValidationRuns.map((run) => ["pr-gate-validation", run]),
	["workspace-tests:0/1", "aws-emulator"],
	BROAD_PLAN,
];

function boxAnswerableDockerRuns(workflow = fabricText): string[] {
	const docker = new Set(dockerValidationRuns);
	return dockerPlans.flatMap((plan) =>
		[...placements(plan, workflow)].flatMap(([run, placed]) =>
			docker.has(run)
				? placed
						.filter(({ request }) => !boxSafe(request))
						.map(
							({ job, request }) =>
								`${plan.join(",")} -> ${run} on ${job}: ${JSON.stringify(request)}`,
						)
				: [],
		),
	);
}

const verificationText = readFileSync(
	join(WORKFLOWS, "verification.yml"),
	"utf8",
);
const MAIN_REF = "refs/heads/main";

function verificationSuites(workflow = verificationText): string[] {
	const on = asObject(workflowDocument(workflow).on);
	const inputs = asObject(asObject(on?.workflow_dispatch)?.inputs);
	return (asList(asObject(inputs?.verification)?.options) ?? []).map(
		(option) => asText(option) ?? "",
	);
}

function verificationPlacements(
	suite: string,
	workflow = verificationText,
): Placement[] {
	const jobs = asObject(workflowDocument(workflow).jobs) ?? {};
	const context = (path: string) => {
		if (path === "github.ref") return MAIN_REF;
		if (path === "inputs.verification") return suite;
		return null;
	};
	return Object.keys(jobs).flatMap((id) => {
		const runsOn = asText(fabricJob(workflow, id)?.["runs-on"]) ?? "";
		const relay = /^\$\{\{ needs\.(relay-[\w-]+)\.outputs\.runner \}\}$/u.exec(
			runsOn,
		)?.[1];
		const relayJob =
			relay === undefined ? undefined : fabricJob(workflow, relay);
		if (relay === undefined || relayJob === undefined) return [];
		if (!conditionHolds(asText(relayJob.if), context)) return [];
		const relayRan = (path: string) =>
			path === `needs.${relay}.result` ? "success" : context(path);
		if (!conditionHolds(asText(fabricJob(workflow, id)?.if), relayRan))
			return [];
		return [{ job: id, request: relayInputs(workflow, relay) }];
	});
}

function suiteNeedsDocker(suite: string): boolean {
	return lanes.find((lane) => lane.id === suite)?.needs.docker === true;
}

function boxAnswerableDockerSuites(workflow = verificationText): string[] {
	return verificationSuites(workflow)
		.filter(suiteNeedsDocker)
		.flatMap((suite) => {
			const placed = verificationPlacements(suite, workflow);
			if (!placed.length) return [`${suite} runs nowhere`];
			return placed
				.filter(({ request }) => !boxSafe(request))
				.map(
					({ job, request }) =>
						`${suite} on ${job}: ${JSON.stringify(request)}`,
				);
		});
}

const laneJobs = lanes.map((lane): WorkflowJob => {
	const run = validationRun(lane);
	const placed =
		run === undefined
			? verificationPlacements(lane.id)
			: placements([run]).get(run);
	return {
		workflow: "lanes",
		id: lane.id,
		name: lane.name,
		runsOn: laneHost.runsOn,
		body: `${LANE_DIR}/${lane.id}.sh`,
		mintsToken: false,
		relayInputs:
			placed === undefined
				? undefined
				: (placed.find(({ request }) => !boxSafe(request)) ?? placed[0])
						?.request,
	};
});
const allJobs: readonly WorkflowJob[] = [...workflowJobs, ...laneJobs];
function needsDocker(job: WorkflowJob): boolean {
	return (
		NEEDS_DOCKER.test(expanded(job.body)) &&
		!Object.hasOwn(DOCKER_OPTIONAL, `${job.workflow}#${job.id}`)
	);
}

const dockerJobs = allJobs.filter(
	(job) =>
		mayQueueOnHostedLabel(job.runsOn) && NEEDS_DOCKER.test(expanded(job.body)),
);
const requiredDockerJobs = dockerJobs.filter(
	(job) => !Object.hasOwn(DOCKER_OPTIONAL, `${job.workflow}#${job.id}`),
);

describe("local pool and Docker-dependent jobs", () => {
	it("finds the Docker-dependent jobs that can queue on a relay or hosted runner, through composite actions and scripts", () => {
		const ids = requiredDockerJobs.map((job) => `${job.workflow}#${job.id}`);
		for (const expected of [
			"lanes#ci-deps-image",
			"lanes#ci-runner-image",
			"lanes#fleet-enrollment-strict-store",
			"fleet-enrollment.yml#strict-store",
		])
			assert.ok(ids.includes(expected), `${expected} not detected`);
	});

	it("marks every lane that reaches Docker, so validation logs in to GHCR first", () => {
		const byId = new Map(lanes.map((lane) => [lane.id, lane]));
		assert.deepEqual(
			dockerJobs
				.filter((job) => job.workflow === "lanes")
				.filter((job) => byId.get(job.id)?.needs.docker !== true)
				.map((job) => job.id),
			[],
		);
		const validation = readFileSync(
			join(ROOT, "scripts/ci/workflow.mts"),
			"utf8",
		);
		for (const pattern of [/\bbucket\.docker &&/gu, /^\t+dockerLogin\(\);$/gmu])
			assert.equal(validation.match(pattern)?.length, 2, String(pattern));
	});

	it("gives every validation Docker lane a relay request no box pool registers", () => {
		assert.ok(dockerValidationRuns.length >= 4, dockerValidationRuns.join());
		assert.deepEqual(boxAnswerableDockerRuns(), []);
		for (const plan of dockerPlans)
			for (const [run, placed] of placements(plan))
				if (dockerValidationRuns.includes(run))
					for (const { job, request } of placed)
						assert.deepEqual(
							request,
							{ github: "ubuntu-latest" },
							`${run} on ${job}`,
						);
	});

	it("runs the Docker lanes on validate-docker, or the whole plan on validate-retry", () => {
		for (const run of ["aws-emulator", "cloudflare-container", "data-live"]) {
			assert.ok(dockerValidationRuns.includes(run), run);
			assert.deepEqual(
				placements(BROAD_PLAN)
					.get(run)
					?.map(({ job }) => job),
				["validate-docker", "validate-retry"],
				run,
			);
		}
		assert.deepEqual(relayInputs(fabricText, "relay-validate-docker"), {
			github: "ubuntu-latest",
		});
	});

	const dockerLanesOutput = (
		workflow: string,
		groups: string,
		distributed: string,
		checked: string,
	) => {
		const outputs = asObject(fabricJob(workflow, "validate")?.outputs);
		const source = /^\$\{\{([\s\S]*)\}\}$/u.exec(
			asText(outputs?.["docker-lanes"]) ?? "",
		)?.[1];
		assert.ok(source);
		return expressionText(
			evaluateExpression(
				source,
				(path) =>
					new Map([
						["steps.distribute.outputs.groups", groups],
						["steps.distribute.outputs.docker-lanes", distributed],
						["steps.check.outputs.docker-lanes", checked],
					]).get(path) ?? null,
			),
		);
	};
	const dockerJobsOnOneRunner = (
		event: string,
		environment: string,
		planner: boolean,
		workflow = fabricText,
	) => {
		const plan = ["pr-gate-validation", "data-live", "pinned-images-docker"];
		const docker = dockerRuns(plan);
		const scoped = scopeLanes(
			plan,
			checkEnv(workflow, "validate", docker, event, environment),
		);
		const excluded = excludedDockerRuns(plan, scoped);
		const reported = dockerLanesOutput(
			workflow,
			"",
			planner ? JSON.stringify(docker) : "",
			excluded.length ? JSON.stringify(excluded) : "",
		);
		return [
			...(dockerRuns(scoped).length ? ["validate"] : []),
			...(reported ? ["validate-docker"] : []),
		];
	};

	it("runs the Docker lanes once, on the runner a pull request already holds when that runner has Docker", () => {
		for (const planner of [true, false]) {
			assert.deepEqual(
				dockerJobsOnOneRunner("pull_request", "github-hosted", planner),
				["validate"],
			);
			for (const [event, environment] of [
				["pull_request", "self-hosted"],
				["merge_group", "github-hosted"],
				["merge_group", "self-hosted"],
			] as const)
				assert.deepEqual(
					dockerJobsOnOneRunner(event, environment, planner),
					["validate-docker"],
					`${event} on ${environment}`,
				);
		}
		assert.equal(
			dockerLanesOutput(fabricText, '[["a"]]', '["data-live"]', ""),
			'["data-live"]',
		);
	});

	it("shows that the planner's report alone loses the Docker lanes of a reused merge group", () => {
		const plannerOnly = fabricText.replace(
			/^( {6}docker-lanes: ).+$/mu,
			"$1${{ steps.distribute.outputs.docker-lanes }}",
		);
		assert.notEqual(plannerOnly, fabricText);
		assert.deepEqual(
			dockerJobsOnOneRunner("merge_group", "github-hosted", false, plannerOnly),
			[],
		);
	});

	it("keeps lanes without Docker on the relays that box pools may answer", () => {
		const placed = placements(["pr-gate-validation"]).get("pr-gate-validation");
		assert.deepEqual(
			placed?.map(({ job }) => job),
			["validate", "validate-parts", "validate-direct", "validate-retry"],
		);
		assert.deepEqual(placed?.[0]?.request, {
			os: "linux",
			github: "ubuntu-latest",
		});
		assert.deepEqual(placed?.[1]?.request, {
			os: "linux",
			cpus: "4",
			github: "ubuntu-latest",
		});
		assert.deepEqual(
			placements(["pr-gate-validation", "data-live"]).get("pr-gate-validation"),
			placed,
		);
	});

	it("reports Docker lanes that a box-answerable relay would take", () => {
		const scope = /^ {10}HOBO_CI_DOCKER: .+\n(?: {12}.+\n)*/mu;
		assert.match(fabricText, scope);
		const unscoped = fabricText.replace(scope, "");
		const allEverywhere = fabricText.replace(
			/(^ {10}HOBO_CI_DOCKER: [\s\S]+?)'exclude'/mu,
			"$1'all'",
		);
		const osRelay = fabricText.replace(
			/(^ {2}relay-validate-docker:\n(?: {4}.+\n)+? {4}with:\n) {6}github: ubuntu-latest\n/mu,
			"$1      os: linux\n      github: ubuntu-latest\n",
		);
		for (const workflow of [unscoped, allEverywhere, osRelay]) {
			assert.notEqual(workflow, fabricText);
			assert.notDeepEqual(boxAnswerableDockerRuns(workflow), []);
		}
		assert.ok(
			boxAnswerableDockerRuns(unscoped).some((finding) =>
				finding.endsWith(
					' on validate: {"os":"linux","github":"ubuntu-latest"}',
				),
			),
		);
		assert.ok(
			boxAnswerableDockerRuns(allEverywhere).some((finding) =>
				finding.includes(" on validate-direct: "),
			),
		);
	});

	it("runs each manual Docker suite only on a relay no box pool registers", () => {
		const docker = verificationSuites().filter(suiteNeedsDocker);
		assert.deepEqual([...docker].sort(), [
			"ci-deps-image",
			"ci-runner-image",
			"dev-cold-loop-gate",
			"release-oci-live",
		]);
		assert.deepEqual(boxAnswerableDockerSuites(), []);
		for (const suite of docker)
			assert.deepEqual(
				verificationPlacements(suite),
				[{ job: "verify-docker", request: { github: "ubuntu-latest" } }],
				suite,
			);
		assert.deepEqual(relayInputs(verificationText, "relay-verify-docker"), {
			github: "ubuntu-latest",
		});
	});

	it("keeps manual suites without Docker on the os: linux relay", () => {
		const plain = verificationSuites().filter(
			(suite) => !suiteNeedsDocker(suite),
		);
		assert.ok(
			plain.includes("scripts-tests") && plain.includes("cli-typecheck"),
		);
		for (const suite of plain)
			assert.deepEqual(
				verificationPlacements(suite),
				[{ job: "verify", request: { os: "linux" } }],
				suite,
			);
	});

	it("reports manual Docker suites that a box-answerable relay would take", () => {
		const relayIf = /^( {2}relay-verify:\n {4}if: ).+\n/mu;
		const relayDocker = /^ {2}relay-verify-docker:\n(?: {4}.+\n)+\n/mu;
		const verifyDocker = /\n {2}verify-docker:\n(?: {4}.+\n?)+$/u;
		assert.match(verificationText, relayIf);
		assert.match(verificationText, relayDocker);
		assert.match(verificationText, verifyDocker);
		const mainWorkflow = verificationText
			.replace(relayIf, "$1github.ref == 'refs/heads/main'\n")
			.replace(relayDocker, "")
			.replace(verifyDocker, "\n");
		const osRelay = verificationText.replace(
			/(^ {2}relay-verify-docker:\n(?: {4}.+\n)+? {4}with:\n) {6}github: ubuntu-latest\n/mu,
			"$1      os: linux\n      github: ubuntu-latest\n",
		);
		const unrouted = verificationText.replace(
			/(^ {2}relay-verify-docker:\n {4}if: .+), "release-oci-live"/mu,
			"$1",
		);
		for (const workflow of [mainWorkflow, osRelay, unrouted]) {
			assert.notEqual(workflow, verificationText);
			assert.notDeepEqual(boxAnswerableDockerSuites(workflow), []);
		}
		assert.ok(
			boxAnswerableDockerSuites(mainWorkflow).includes(
				'release-oci-live on verify: {"os":"linux"}',
			),
		);
		assert.ok(
			boxAnswerableDockerSuites(unrouted).includes(
				"release-oci-live runs nowhere",
			),
		);
	});

	it("lets RelayRunner route the validation job that runs every lane", () => {
		assert.equal(relayOf(laneHost), "relay-validate");
		const relay = workflowJobs.find(
			(job) => job.workflow === "hobo-ci.yml" && job.id === "relay-validate",
		);
		assert.ok(relay);
		assert.match(relay.body, /^ {4}uses: relayrunner\//mu);
	});

	it("names a reason only for jobs that really reach Docker", () => {
		const detected = new Set(
			dockerJobs.map((job) => `${job.workflow}#${job.id}`),
		);
		for (const id of Object.keys(DOCKER_OPTIONAL))
			assert.ok(detected.has(id), `${id} no longer reaches Docker; drop it`);
	});

	it("keeps every guarded composite action guarded", () => {
		for (const action of Object.keys(DOCKER_GUARDED_ACTIONS)) {
			const text = readFileSync(
				join(ROOT, ".github/actions", action, "action.yml"),
				"utf8",
			);
			assert.match(text, /\[ -S \/var\/run\/docker\.sock \]/u);
		}
	});

	it("routes Docker-dependent jobs through a relay that asks for a GitHub-hosted image no box pool registers", () => {
		const guarded = allJobs.filter(
			(job) =>
				!/^ {4}uses: /mu.test(job.body) &&
				((job.mintsToken && relayOf(job) === undefined) || needsDocker(job)),
		);
		const minting = allJobs
			.filter((job) => job.mintsToken)
			.map((job) => `${job.workflow}#${job.id}`);
		const ids = guarded.map((job) => `${job.workflow}#${job.id}`);
		for (const expected of [
			"release-hobo.yml#release-toolchain-image",
			"ci-deps-publish.yml#publish",
			"lanes#ci-deps-image",
			"fleet-enrollment.yml#strict-store",
		])
			assert.ok(ids.includes(expected), `${expected} not detected`);
		for (const expected of [
			"release-hobo.yml#release-publish",
			"release-hobo.yml#release-publish-cli",
			"release-hobo.yml#release-service-images",
			"release-hobo.yml#release-tag",
			"release-hobo.yml#release-npm",
			"hosting-evidence.yml#observe",
		])
			assert.ok(minting.includes(expected), `${expected} not detected`);
		const boxLabels = new Set<string>(JOB_MATCHERS.local.labelsAny);
		assert.deepEqual(
			guarded
				.filter((job) => {
					if (job.relayInputs !== undefined)
						return !boxSafe(job.relayInputs) && job.relayInputs.os !== "linux";
					const relay = relayOf(job);
					if (relay === undefined) return true;
					const request = allJobs.find(
						(candidate) =>
							candidate.workflow === job.workflow && candidate.id === relay,
					);
					if (
						request === undefined ||
						!/^ {4}uses: relayrunner\/actions\/\.github\/workflows\/relay\.yml@[0-9a-f]{40}(?: #[^\n]*)?$/mu.test(
							request.body,
						)
					)
						return true;
					const image = hostedRelayImage(request);
					if (needsDocker(job))
						return image === undefined || boxLabels.has(image);
					if (!/^ {4}with:/mu.test(request.body)) return false;
					if (/^ {6}os: linux$/mu.test(request.body)) return false;
					return image === undefined || boxLabels.has(image);
				})
				.map((job) => `${job.workflow}#${job.id}: ${job.runsOn}`),
			[],
		);
	});

	it("reads a job's relay and the hosted image that relay asks for", () => {
		const [relay, job, fixed, osRelay] = jobsOf(
			"w.yml",
			[
				"jobs:",
				"  relay-a:",
				"    permissions: {}",
				"    uses: relayrunner/actions/.github/workflows/relay.yml@0000000000000000000000000000000000000000",
				"    with:",
				"      github: ubuntu-latest",
				"  a:",
				"    needs: [relay-a]",
				`    runs-on: ${relayRunsOn("relay-a")}`,
				"  b:",
				"    runs-on: ubuntu-24.04",
				"  relay-c:",
				"    uses: relayrunner/actions/.github/workflows/relay.yml@0000000000000000000000000000000000000000",
				"    with:",
				"      os: linux",
				"",
			].join("\n"),
		);
		assert.ok(relay && job && fixed && osRelay);
		assert.equal(relayOf(job), "relay-a");
		assert.equal(relayOf(fixed), undefined);
		assert.equal(hostedRelayImage(relay), "ubuntu-latest");
		assert.equal(hostedRelayImage(osRelay), undefined);
		assert.equal(hostedRelayImage(undefined), undefined);
		const [listed] = jobsOf(
			"w.yml",
			"permissions:\n  id-token: write\njobs:\n  a:\n    runs-on:\n      - ubuntu-24.04\n",
		);
		assert.equal(listed?.runsOn, "ubuntu-24.04");
		assert.equal(listed?.mintsToken, true);
		const [writeAll] = jobsOf(
			"w.yml",
			"jobs:\n  a:\n    runs-on: ubuntu-26.04\n    permissions: write-all\n",
		);
		assert.equal(writeAll?.mintsToken, true);
		const [commented] = jobsOf(
			"w.yml",
			"jobs:\n  a:\n    runs-on: ubuntu-26.04\n    permissions:\n      id-token: write # sign\n",
		);
		assert.equal(commented?.mintsToken, true);
	});

	it("leaves ordinary single-label hosted jobs to the local pool", () => {
		assert.equal(
			jobEligible(
				{ id: 1, name: "unit tests", labels: ["ubuntu-24.04"], createdAtMs: 0 },
				JOB_MATCHERS.local,
				Date.now(),
			),
			true,
		);
	});
});
