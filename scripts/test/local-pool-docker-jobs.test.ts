import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	hostedPartsRunsOn,
	LANE_BUCKET_FILE,
	relayRunsOn,
} from "../checks/lint-actions.ts";
import { asObject, asText } from "../ci/attestation.mts";
import { LANE_DIR, type Lane, loadLanes } from "../ci/ci-lanes.mts";
import { JOB_MATCHERS, jobEligible } from "../ci/pool-routing.mts";
import {
	hostedOnlyParts,
	splitsValidation,
	validationPartition,
} from "../ci/validation-pool.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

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
const laneJob = workflowJobs.find(
	(job) => job.workflow === LANE_BUCKET_FILE && job.id === "lane",
);
assert.ok(laneJob, `${LANE_BUCKET_FILE} runs no lane job`);
type RelayInputs = Readonly<Record<string, string>>;
type Decision = (
	planned: readonly string[],
	groups: readonly string[][],
	yields: boolean,
	keeps: boolean,
) => boolean;

const VALIDATION_EVENTS = ["pull_request", "merge_group"];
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

function partRequest(
	workflow: string,
	part: number,
	hosted: readonly number[],
) {
	const job = fabricJob(workflow, "validate-parts");
	const runsOn = asText(job?.["runs-on"]);
	if (runsOn === hostedPartsRunsOn("relay-validate-parts"))
		return hosted.includes(part)
			? { github: "ubuntu-latest" }
			: relayInputs(workflow, "relay-validate-parts");
	if (runsOn === relayRunsOn("relay-validate-parts"))
		return relayInputs(workflow, "relay-validate-parts");
	throw new Error(`validate-parts runs on an unknown label: ${runsOn}`);
}

function laneRequests(
	planned: readonly string[],
	{ workflow = fabricText, decide = splitsValidation as Decision } = {},
): Map<string, RelayInputs> {
	const groups = validationPartition(planned);
	const requests = new Map<string, RelayInputs>();
	for (const [yields, keeps] of [
		[true, false],
		[false, false],
		[false, true],
		[true, true],
	] as const) {
		const split = decide(planned, groups, yields, keeps);
		const hosted = hostedOnlyParts(groups);
		const answers: [string, RelayInputs][] = split
			? groups.flatMap((group, part) =>
					group.map((run): [string, RelayInputs] => [
						run,
						partRequest(workflow, part, hosted),
					]),
				)
			: planned.map((run) => [run, relayInputs(workflow, "relay-validate")]);
		for (const [run, request] of answers) {
			const seen = requests.get(run);
			if (seen === undefined || boxSafe(seen)) requests.set(run, request);
		}
	}
	return requests;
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
	["workspace-tests:0/1", "aws-emulator", "data-live", "pr-affected"],
	BROAD_PLAN,
];

function boxAnswerableDockerRuns(
	options?: Parameters<typeof laneRequests>[1],
): string[] {
	const docker = new Set(dockerValidationRuns);
	return dockerPlans.flatMap((plan) =>
		[...laneRequests(plan, options)]
			.filter(([run, request]) => docker.has(run) && !boxSafe(request))
			.map(
				([run, request]) =>
					`${plan.join(",")} -> ${run}: ${JSON.stringify(request)}`,
			),
	);
}

const manualRelay = relayInputs(
	readFileSync(join(WORKFLOWS, "verification.yml"), "utf8"),
	"relay-verify",
);
const laneJobs = lanes.map((lane): WorkflowJob => {
	const run = validationRun(lane);
	return {
		workflow: "lanes",
		id: lane.id,
		name: lane.name,
		runsOn: laneJob.runsOn,
		body: `${LANE_DIR}/${lane.id}.sh`,
		mintsToken: false,
		relayInputs: run === undefined ? manualRelay : laneRequests([run]).get(run),
	};
});
const allJobs: readonly WorkflowJob[] = [
	...workflowJobs.filter((job) => job !== laneJob),
	...laneJobs,
];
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

	it("marks every lane that reaches Docker, so its bucket logs in to GHCR first", () => {
		const byId = new Map(lanes.map((lane) => [lane.id, lane]));
		assert.deepEqual(
			dockerJobs
				.filter((job) => job.workflow === "lanes")
				.filter((job) => byId.get(job.id)?.needs.docker !== true)
				.map((job) => job.id),
			[],
		);
		assert.match(
			laneJob.body,
			/^ {6}- name: Log in to GHCR for image lanes\n {8}if: inputs\.docker\n/mu,
		);
	});

	it("gives every validation Docker lane a relay request no box pool registers", () => {
		assert.ok(dockerValidationRuns.length >= 4, dockerValidationRuns.join());
		assert.deepEqual(boxAnswerableDockerRuns(), []);
		for (const plan of dockerPlans)
			for (const [run, request] of laneRequests(plan))
				if (dockerValidationRuns.includes(run))
					assert.deepEqual(request, { github: "ubuntu-latest" }, run);
	});

	it("keeps lanes without Docker on the relays that box pools may answer", () => {
		const requests = laneRequests(["pr-gate-validation"]);
		assert.deepEqual(requests.get("pr-gate-validation"), {
			os: "linux",
			github: "ubuntu-latest",
		});
		const broad = laneRequests(BROAD_PLAN);
		assert.deepEqual(broad.get("workspace-tests:0/8"), {
			os: "linux",
			cpus: "4",
			github: "ubuntu-latest",
		});
	});

	it("reports Docker lanes sent to a box-answerable relay by the unguarded workflow", () => {
		const unguarded = fabricText.replace(
			hostedPartsRunsOn("relay-validate-parts"),
			relayRunsOn("relay-validate-parts"),
		);
		assert.notEqual(unguarded, fabricText);
		const costOnly: Decision = (_planned, groups, yields, keeps) =>
			groups.length > 0 && !yields && keeps;
		for (const options of [
			{ workflow: unguarded },
			{ decide: costOnly },
			{ workflow: unguarded, decide: costOnly },
		])
			assert.notDeepEqual(boxAnswerableDockerRuns(options), []);
		assert.ok(
			boxAnswerableDockerRuns({ decide: costOnly }).some((finding) =>
				finding.endsWith(': {"os":"linux","github":"ubuntu-latest"}'),
			),
		);
	});

	it("lets RelayRunner route every bucket using dashboard defaults", () => {
		assert.equal(relayOf(laneJob), "relay-lane");
		const relay = workflowJobs.find(
			(job) => job.workflow === LANE_BUCKET_FILE && job.id === "relay-lane",
		);
		assert.ok(relay);
		assert.doesNotMatch(relay.body, /^ {4}with:/mu);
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

	it("routes Docker-dependent jobs through dashboard defaults or a GitHub-hosted relay", () => {
		const guarded = allJobs.filter(
			(job) =>
				!/^ {4}uses: /mu.test(job.body) &&
				((job.mintsToken && relayOf(job) === undefined) ||
					(NEEDS_DOCKER.test(expanded(job.body)) &&
						!Object.hasOwn(DOCKER_OPTIONAL, `${job.workflow}#${job.id}`))),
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
					if (!/^ {4}with:/mu.test(request.body)) return false;
					if (/^ {6}os: linux$/mu.test(request.body)) return false;
					const image = hostedRelayImage(request);
					if (image === undefined && /^ {6}os: linux$/mu.test(request.body))
						return false;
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
