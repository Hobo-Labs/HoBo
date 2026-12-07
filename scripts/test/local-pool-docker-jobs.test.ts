import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	BOX_FREE_HOSTED_RUNS_ON,
	DOCKER_ROUTED_RUNS_ON,
} from "../checks/lint-actions.ts";
import {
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
	"hobo-ci.yml#dev-cold-loop-gate":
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
}>;

const TOKEN_GRANT = /^ {2}(?:attestations|id-token): write$/mu;

function workflowGrantsToken(text: string): boolean {
	const permissions = /^permissions:\n((?: {2}.+\n)+)/mu.exec(text)?.[1] ?? "";
	return TOKEN_GRANT.test(permissions);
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
				/^ {6}(?:attestations|id-token): write$/mu.test(block) ||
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

function reachableLabels(runsOn: string): string[] {
	if (runsOn === DOCKER_ROUTED_RUNS_ON) return [BOX_FREE_HOSTED_RUNS_ON];
	if (runsOn.startsWith("${{"))
		return [
			...new Set([
				...[...runsOn.matchAll(/'([\w.-]+)'/gu)].flatMap((match) =>
					match[1] === undefined ? [] : [match[1]],
				),
				...(/outputs\.(?:shard_)?runner\b/u.test(runsOn)
					? [HOSTED_FALLBACK_RUNNER]
					: []),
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

function mayQueueOnHostedLabel(runsOn: string): boolean {
	return (
		runsOn.includes("ubuntu-24.04") ||
		runsOn.includes("outputs.runner") ||
		runsOn.includes("outputs.shard_runner")
	);
}

const allJobs = readdirSync(WORKFLOWS)
	.filter((file) => /\.ya?ml$/u.test(file))
	.flatMap((file) => jobsOf(file, readFileSync(join(WORKFLOWS, file), "utf8")));
const dockerJobs = allJobs.filter(
	(job) =>
		mayQueueOnHostedLabel(job.runsOn) && NEEDS_DOCKER.test(expanded(job.body)),
);
const requiredDockerJobs = dockerJobs.filter(
	(job) => !Object.hasOwn(DOCKER_OPTIONAL, `${job.workflow}#${job.id}`),
);

describe("local pool and Docker-dependent jobs", () => {
	it("finds the Docker-dependent jobs that can queue on ubuntu-24.04, through composite actions and scripts", () => {
		const ids = requiredDockerJobs.map((job) => `${job.workflow}#${job.id}`);
		for (const expected of [
			"hobo-ci.yml#ci-deps-image",
			"fleet-enrollment.yml#strict-store",
		])
			assert.ok(ids.includes(expected), `${expected} not detected`);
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
				job.runsOn !== "" &&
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
			"hobo-ci.yml#ci-deps-image",
			"fleet-enrollment.yml#strict-store",
			"hosting-evidence.yml#observe",
		])
			assert.ok(ids.includes(expected), `${expected} not detected`);
		assert.deepEqual(
			guarded
				.filter(
					(job) =>
						reachableLabels(job.runsOn).some((label) => boxLabels.has(label)) &&
						!Object.hasOwn(BOX_LABEL_EXPOSURE, `${job.workflow}#${job.id}`),
				)
				.map((job) => `${job.workflow}#${job.id}: ${job.runsOn}`),
			[],
		);
		for (const id of Object.keys(BOX_LABEL_EXPOSURE))
			assert.ok(ids.includes(id), `${id} no longer needs an exposure reason`);
		assert.ok(!boxLabels.has(BOX_FREE_HOSTED_RUNS_ON));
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
		assert.deepEqual(reachableLabels("${{ needs.route.outputs.runner }}"), [
			HOSTED_FALLBACK_RUNNER,
		]);
		assert.deepEqual(reachableLabels(DOCKER_ROUTED_RUNS_ON), [
			BOX_FREE_HOSTED_RUNS_ON,
		]);
		const [job] = jobsOf(
			"w.yml",
			"permissions:\n  id-token: write\njobs:\n  a:\n    runs-on:\n      - ubuntu-24.04\n",
		);
		assert.equal(job?.runsOn, "ubuntu-24.04");
		assert.equal(job?.mintsToken, true);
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
