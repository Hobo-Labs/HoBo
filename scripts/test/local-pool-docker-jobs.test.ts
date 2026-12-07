import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	BOX_FREE_HOSTED_RUNS_ON,
	CLASS_RUNS_ON,
	DOCKER_ROUTED_RUNS_ON,
	LANES_RUNS_ON,
	PRIVILEGED_LANES_RUNS_ON,
} from "../checks/lint-actions.ts";
import {
	elevated,
	LANE_DIR,
	type Lane,
	loadLanes,
	parseLane,
	plan,
} from "../ci/ci-lanes.mts";
import {
	dockerRunner,
	HOSTED_FALLBACK_RUNNER,
	JOB_MATCHERS,
	jobEligible,
} from "../ci/pool-routing.mts";

const ROOT = join(import.meta.dirname, "../..");
const WORKFLOWS = join(ROOT, ".github/workflows");
const NEEDS_DOCKER =
	/\bdocker (?:login|pull|push|build|buildx|image|manifest|run|tag|info|load|save)\b|docker\.sock|docker\/(?:setup-buildx|login|build-push)-action|ensure-ci-worker-image\.mts|testcontainers/iu;
const LOCAL_ACTION = /\.github\/actions\/([\w-]+)/gu;
const SHELL_SCRIPT =
	/(?:^|[\s"'])((?:scripts|packages|\.github)\/[\w./-]+\.sh)\b/gmu;

const DOCKER_OPTIONAL = {
	"hobo-ci.yml#main-gate-plan":
		"its Docker steps run only when HOBO_CI_PNPM_STORE_MOUNTED=1, which only the isolated-worker daemon sets",
	"lanes#dev-cold-loop-gate":
		"without the worker image it isolates the network with sudo unshare --net instead of docker run",
} satisfies Readonly<Record<string, string>>;

const BOX_LABEL_EXPOSURE = {
	"release-pricing.yml#pricing-release-publish":
		"publishes the pricing package with an OIDC token and no Docker; it stays on ubuntu-24.04 with the pricing release",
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
	labels?: readonly string[];
}>;

function workflowGrantsToken(text: string): boolean {
	if (/^permissions: write-all\b/mu.test(text)) return true;
	const permissions = /^permissions:\n((?: {2}.+\n)+)/mu.exec(text)?.[1] ?? "";
	return /^ {2}(?:attestations|id-token): write\b/mu.test(permissions);
}

type CiConfig = Readonly<{
	runnerRouting: Readonly<{
		labels: Readonly<Record<string, string>>;
		externalPools?: readonly Readonly<{ labels: readonly string[] }>[];
	}>;
	integrations?: readonly Readonly<{ runsOn?: readonly string[] }>[];
}>;

const ciConfig = JSON.parse(
	readFileSync(join(ROOT, ".hobo/ci.json"), "utf8"),
) as CiConfig;
const ROUTE_LABELS: readonly string[] = [
	...new Set([
		HOSTED_FALLBACK_RUNNER,
		...Object.values(ciConfig.runnerRouting.labels),
		...(ciConfig.runnerRouting.externalPools ?? []).flatMap(
			(pool) => pool.labels,
		),
		...(ciConfig.integrations ?? []).flatMap(
			(integration) => integration.runsOn ?? [],
		),
	]),
];
const CLASS_ROUTE_LABELS: readonly string[] = [
	ciConfig.runnerRouting.labels.fleet ?? "",
	ciConfig.runnerRouting.labels.trunk ?? "",
];
const DOCKER_ROUTE_LABELS: readonly string[] = [
	...new Set(ROUTE_LABELS.map(dockerRunner)),
];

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

function reachableLabels(declared: string): string[] {
	const runsOn = declared.replace(/\s+#.*$/u, "").trim();
	if (/outputs\.docker_runner\b/u.test(runsOn)) return [...DOCKER_ROUTE_LABELS];
	if (/outputs\.class_runner\b/u.test(runsOn)) return [...CLASS_ROUTE_LABELS];
	if (runsOn.startsWith("${{"))
		return [
			...new Set([
				...[...runsOn.matchAll(/'([\w.-]+)'/gu)].flatMap((match) =>
					match[1] === undefined ? [] : [match[1]],
				),
				...(/outputs\.\w*runner\b/u.test(runsOn) ? ROUTE_LABELS : []),
			]),
		];
	return runsOn
		.replace(/^\[|\]$/gu, "")
		.split(",")
		.map((label) => label.trim().replace(/^["']|["']$/gu, ""))
		.filter((label) => /^[\w.-]+$/u.test(label));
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

function mayQueueOnRoutedOrHostedLabel(runsOn: string): boolean {
	return /ubuntu-24\.04|\brunner\b|_runner\b/u.test(runsOn);
}

function jobLabels(job: WorkflowJob): readonly string[] {
	return job.labels ?? reachableLabels(job.runsOn);
}

function laneLabels(lane: Lane): string[] {
	return [
		...new Set(
			ROUTE_LABELS.flatMap((label) => {
				const planned = plan({
					lanes: [{ ...lane, events: ["pull_request"] }],
					event: "pull_request",
					changed: null,
					attestedJobs: [],
					scope: () => ({ needed: true, reason: "" }),
					targetSeconds: 240,
					maxBuckets: 1,
					cpus: 4,
					runners: { runner: label, docker: dockerRunner(label) },
				});
				return [...planned.buckets, ...planned.privileged].map(
					(bucket) => bucket.runner,
				);
			}),
		),
	];
}

const DOCKER_BUCKET_GATES = new Map([
	[LANES_RUNS_ON, "if: matrix.bucket.docker"],
	[
		PRIVILEGED_LANES_RUNS_ON,
		"if: fromJSON(needs.route.outputs.lanes-privileged)[0].docker",
	],
]);
const dockerBucketLabels = laneLabels(
	parseLane(
		JSON.stringify({
			id: "docker-bucket",
			events: ["pull_request"],
			seconds: 1,
			needs: { docker: true },
		}),
		"docker-bucket.json",
	),
);
const workflowJobs = readdirSync(WORKFLOWS)
	.filter((file) => /\.ya?ml$/u.test(file))
	.flatMap((file) => jobsOf(file, readFileSync(join(WORKFLOWS, file), "utf8")))
	.map((job) =>
		DOCKER_BUCKET_GATES.has(job.runsOn)
			? { ...job, labels: dockerBucketLabels }
			: job,
	);
const laneJobs = loadLanes(join(ROOT, LANE_DIR)).map((lane): WorkflowJob => {
	const bucket = workflowJobs.find(
		(job) =>
			job.workflow === "hobo-ci.yml" &&
			job.id === (elevated(lane) ? "lanes-privileged" : "lanes"),
	);
	assert.ok(bucket, `no bucket job runs lane ${lane.id}`);
	return {
		workflow: "lanes",
		id: lane.id,
		name: bucket.name,
		runsOn: bucket.runsOn,
		body: `${LANE_DIR}/${lane.id}.sh`,
		mintsToken: false,
		labels: laneLabels(lane),
	};
});
const allJobs = [...workflowJobs, ...laneJobs];
const dockerJobs = allJobs.filter(
	(job) =>
		mayQueueOnRoutedOrHostedLabel(job.runsOn) &&
		NEEDS_DOCKER.test(expanded(job.body)),
);
const requiredDockerJobs = dockerJobs.filter(
	(job) => !Object.hasOwn(DOCKER_OPTIONAL, `${job.workflow}#${job.id}`),
);

describe("local pool and Docker-dependent jobs", () => {
	it("finds the Docker-dependent jobs on a routed or hosted label, through composite actions and scripts", () => {
		const ids = requiredDockerJobs.map((job) => `${job.workflow}#${job.id}`);
		for (const expected of [
			"lanes#ci-deps-image",
			"lanes#ci-runner-image",
			"lanes#fleet-enrollment-strict-store",
			"fleet-enrollment.yml#strict-store",
		])
			assert.ok(ids.includes(expected), `${expected} not detected`);
	});

	it("marks every lane that reaches Docker, so its bucket logs in to GHCR first", () => {
		const lanes = new Map(
			loadLanes(join(ROOT, LANE_DIR)).map((lane) => [lane.id, lane]),
		);
		assert.deepEqual(
			dockerJobs
				.filter((job) => job.workflow === "lanes")
				.filter((job) => lanes.get(job.id)?.needs.docker !== true)
				.map((job) => job.id),
			[],
		);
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

	it("keeps every Docker-dependent job, and every fixed-label job that attests or holds an OIDC token, off every label the Docker-less local pool registers runners for, whatever the route falls back to", () => {
		const boxLabels = new Set<string>(JOB_MATCHERS.local.labelsAny);
		const guarded = allJobs.filter(
			(job) =>
				!/^ {4}uses: /mu.test(job.body) &&
				((job.mintsToken &&
					!/outputs\.(?:shard_)?runner\b/u.test(job.runsOn)) ||
					(NEEDS_DOCKER.test(expanded(job.body)) &&
						!Object.hasOwn(DOCKER_OPTIONAL, `${job.workflow}#${job.id}`))),
		);
		const ids = guarded.map((job) => `${job.workflow}#${job.id}`);
		for (const expected of [
			"release-hobo.yml#release-publish",
			"release-hobo.yml#release-attest",
			"release-hobo.yml#release-service-images",
			"release-hobo.yml#release-toolchain-image",
			"release-hobo.yml#release-tag",
			"release-hobo.yml#release-npm",
			"ci-deps-publish.yml#publish",
			"fleet-enrollment.yml#strict-store",
			"hosting-evidence.yml#observe",
		])
			assert.ok(ids.includes(expected), `${expected} not detected`);
		assert.deepEqual(
			guarded
				.filter((job) => jobLabels(job).length === 0)
				.map((job) => `${job.workflow}#${job.id}: ${job.runsOn}`),
			[],
			"a guarded job whose runner labels this test cannot read",
		);
		assert.deepEqual(
			guarded
				.filter(
					(job) =>
						jobLabels(job).some((label) => boxLabels.has(label)) &&
						!Object.hasOwn(BOX_LABEL_EXPOSURE, `${job.workflow}#${job.id}`),
				)
				.map((job) => `${job.workflow}#${job.id}: ${job.runsOn}`),
			[],
		);
		for (const id of Object.keys(BOX_LABEL_EXPOSURE))
			assert.ok(ids.includes(id), `${id} no longer needs an exposure reason`);
		assert.ok(!boxLabels.has(BOX_FREE_HOSTED_RUNS_ON));
		for (const label of boxLabels)
			assert.equal(
				dockerRunner(label),
				BOX_FREE_HOSTED_RUNS_ON,
				`the route's Docker runner maps ${label}, a label the local pool serves`,
			);
	});

	it("runs the lane buckets on the runner the planner wrote from the route's answers", () => {
		const runsOn = new Map(
			workflowJobs
				.filter((job) => job.workflow === "hobo-ci.yml")
				.map((job) => [job.id, job.runsOn]),
		);
		assert.equal(runsOn.get("lanes"), LANES_RUNS_ON);
		assert.equal(runsOn.get("lanes-privileged"), PRIVILEGED_LANES_RUNS_ON);
		for (const [expression, gate] of DOCKER_BUCKET_GATES) {
			const job = workflowJobs.find((entry) => entry.runsOn === expression);
			assert.ok(
				job?.body.includes(gate),
				`${job?.id} logs in only for a Docker bucket`,
			);
		}
		assert.deepEqual(dockerBucketLabels, DOCKER_ROUTE_LABELS);
		const lanes = new Map(
			loadLanes(join(ROOT, LANE_DIR)).map((lane) => [lane.id, lane]),
		);
		const docker = lanes.get("ci-deps-image");
		assert.ok(docker?.needs.docker);
		assert.deepEqual(laneLabels(docker), DOCKER_ROUTE_LABELS);
		const plain = [...lanes.values()].find(
			(lane) => !lane.needs.docker && !elevated(lane),
		);
		assert.ok(plain);
		assert.deepEqual(laneLabels(plain), ROUTE_LABELS);
	});

	it("reads every form a runs-on label can take", () => {
		assert.deepEqual(reachableLabels("ubuntu-24.04"), ["ubuntu-24.04"]);
		assert.deepEqual(reachableLabels('[ubuntu-24.04, "boat"]'), [
			"ubuntu-24.04",
			"boat",
		]);
		assert.ok(
			reachableLabels(
				"${{ needs.relay-x.result == 'success' && needs.relay-x.outputs.runner || 'ubuntu-24.04' }}",
			).includes("ubuntu-24.04"),
		);
		assert.deepEqual(
			reachableLabels("${{ needs.route.outputs.runner }}"),
			ROUTE_LABELS,
		);
		assert.ok(ROUTE_LABELS.includes(HOSTED_FALLBACK_RUNNER));
		assert.ok(ROUTE_LABELS.includes("boat"));
		assert.deepEqual(
			reachableLabels("${{ needs.route.outputs.box_runner }}"),
			ROUTE_LABELS,
		);
		assert.deepEqual(reachableLabels(CLASS_RUNS_ON), ["hobo", "hobo-trunk"]);
		const dockerRoute = reachableLabels(DOCKER_ROUTED_RUNS_ON);
		assert.deepEqual(dockerRoute, DOCKER_ROUTE_LABELS);
		assert.ok(dockerRoute.includes(BOX_FREE_HOSTED_RUNS_ON));
		for (const label of JOB_MATCHERS.local.labelsAny)
			assert.ok(!dockerRoute.includes(label), label);
		assert.deepEqual(reachableLabels("ubuntu-24.04 # hosted"), [
			"ubuntu-24.04",
		]);
		assert.deepEqual(reachableLabels("${{ matrix.label }}"), []);
		const [job] = jobsOf(
			"w.yml",
			"permissions:\n  id-token: write\njobs:\n  a:\n    runs-on:\n      - ubuntu-24.04\n",
		);
		assert.equal(job?.runsOn, "ubuntu-24.04");
		assert.equal(job?.mintsToken, true);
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
