import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { JOB_MATCHERS, jobEligible } from "../ci/pool-routing.mts";

const WORKFLOWS = join(import.meta.dirname, "../../.github/workflows");
const NEEDS_DOCKER =
	/\bdocker (?:login|pull|push|build|buildx|image|manifest|run|tag|info|load|save)\b|docker\.sock|docker\/(?:setup-buildx|login|build-push)-action|ensure-ci-worker-image\.mts|testcontainers/iu;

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

function hostedFallback(runsOn: string): boolean {
	return runsOn === "ubuntu-24.04" || runsOn.includes("route.outputs.runner");
}

const dockerJobs = readdirSync(WORKFLOWS)
	.filter((file) => /\.ya?ml$/u.test(file))
	.flatMap((file) => jobsOf(file, readFileSync(join(WORKFLOWS, file), "utf8")))
	.filter((job) => hostedFallback(job.runsOn) && NEEDS_DOCKER.test(job.body));

describe("local pool and Docker-dependent jobs", () => {
	it("finds the Docker-dependent jobs that can queue on ubuntu-24.04", () => {
		const ids = dockerJobs.map((job) => `${job.workflow}#${job.id}`);
		for (const expected of [
			"release-hobo.yml#release-publish",
			"release-hobo.yml#release-service-images",
			"release-hobo.yml#release-toolchain-image",
			"hobo-ci.yml#main-gate-plan",
			"hobo-ci.yml#ci-deps-image",
			"fleet-enrollment.yml#strict-store",
		])
			assert.ok(ids.includes(expected), `${expected} not detected`);
	});

	it("never lets the Docker-less local pool take a Docker-dependent hosted job", () => {
		const taken = dockerJobs.filter((job) =>
			jobEligible(
				{
					id: 1,
					name: `${job.name} (matrix-leg)`,
					labels: ["ubuntu-24.04"],
					createdAtMs: 0,
				},
				JOB_MATCHERS.local,
				Date.now(),
			),
		);
		assert.deepEqual(
			taken.map((job) => `${job.workflow}#${job.id}: ${job.name}`),
			[],
		);
	});

	it("keeps release Docker jobs off a box still running the earlier matcher copy", () => {
		const boxCopyFragments = [
			"emulator",
			"docker",
			"oci image",
			"container",
			"live data engines",
			"testcontainers",
		];
		const exposed = dockerJobs
			.filter((job) => job.workflow === "release-hobo.yml")
			.filter(
				(job) =>
					!boxCopyFragments.some((fragment) =>
						job.name.toLowerCase().includes(fragment),
					),
			);
		assert.deepEqual(
			exposed.map((job) => `${job.id}: ${job.name}`),
			[],
		);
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
