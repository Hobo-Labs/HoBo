import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BOX_FREE_HOSTED_RUNS_ON } from "../checks/lint-actions.ts";
import { elevated, LANE_DIR, loadLanes } from "../ci/ci-lanes.mts";
import { JOB_MATCHERS, jobEligible } from "../ci/pool-routing.mts";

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
}>;

function jobsOf(workflow: string, text: string): WorkflowJob[] {
	const jobs = text.split(/^jobs:\n/mu)[1] ?? "";
	return jobs
		.split(/^(?= {2}[\w-]+:\n)/mu)
		.map((block) => {
			const id = /^ {2}([\w-]+):\n/u.exec(block)?.[1] ?? "";
			const name = /^ {4}name: (.+)$/mu.exec(block)?.[1]?.trim() ?? id;
			const runsOn = /^ {4}runs-on: (.+)$/mu.exec(block)?.[1]?.trim() ?? "";
			return { workflow, id, name, runsOn, body: block };
		})
		.filter((job) => job.id !== "");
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
	return (
		runsOn.includes("ubuntu-24.04") ||
		runsOn.includes("outputs.runner") ||
		runsOn.includes("outputs.shard_runner")
	);
}

const workflowJobs = readdirSync(WORKFLOWS)
	.filter((file) => /\.ya?ml$/u.test(file))
	.flatMap((file) => jobsOf(file, readFileSync(join(WORKFLOWS, file), "utf8")));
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
	};
});
const allJobs = [...workflowJobs, ...laneJobs];
const dockerJobs = allJobs.filter(
	(job) =>
		mayQueueOnHostedLabel(job.runsOn) && NEEDS_DOCKER.test(expanded(job.body)),
);
const requiredDockerJobs = dockerJobs.filter(
	(job) => !Object.hasOwn(DOCKER_OPTIONAL, `${job.workflow}#${job.id}`),
);

function takenByLocalPool(job: WorkflowJob): boolean {
	return jobEligible(
		{
			id: 1,
			name: `${job.name} (matrix-leg)`,
			labels: ["ubuntu-24.04"],
			createdAtMs: 0,
		},
		JOB_MATCHERS.local,
		Date.now(),
	);
}

describe("local pool and Docker-dependent jobs", () => {
	it("finds the Docker-dependent jobs that can queue on ubuntu-24.04, through composite actions and scripts", () => {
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

	it("never lets the Docker-less local pool take a Docker-dependent hosted job", () => {
		assert.deepEqual(
			requiredDockerJobs
				.filter(takenByLocalPool)
				.map((job) => `${job.workflow}#${job.id}: ${job.name}`),
			[],
		);
	});

	it("puts every job that needs Docker, attests or holds an OIDC token, and asks for a fixed hosted label, on one the Docker-less local pool never registers runners for", () => {
		const boxLabels = new Set<string>(JOB_MATCHERS.local.labelsAny);
		const fixedHosted = allJobs.filter(
			(job) =>
				/^[\w.-]+$/u.test(job.runsOn) &&
				(NEEDS_DOCKER.test(expanded(job.body)) ||
					/^ {6}(?:attestations|id-token): write$/mu.test(job.body)),
		);
		const ids = fixedHosted.map((job) => `${job.workflow}#${job.id}`);
		for (const expected of [
			"release-hobo.yml#release-publish",
			"release-hobo.yml#release-attest",
			"release-hobo.yml#release-service-images",
			"release-hobo.yml#release-toolchain-image",
			"release-hobo.yml#release-tag",
			"release-hobo.yml#release-npm",
			"ci-deps-publish.yml#publish",
		])
			assert.ok(ids.includes(expected), `${expected} not detected`);
		assert.deepEqual(
			fixedHosted
				.filter(
					(job) =>
						boxLabels.has(job.runsOn) &&
						!Object.hasOwn(BOX_LABEL_EXPOSURE, `${job.workflow}#${job.id}`),
				)
				.map((job) => `${job.workflow}#${job.id}: ${job.runsOn}`),
			[],
		);
		for (const id of Object.keys(BOX_LABEL_EXPOSURE))
			assert.ok(ids.includes(id), `${id} no longer needs an exposure reason`);
		assert.ok(!boxLabels.has(BOX_FREE_HOSTED_RUNS_ON));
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
