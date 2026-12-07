import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	bindingExitCode,
	githubHostedOnly,
	MISBOUND_EXIT_CODE,
	runnerBinding,
} from "../../.github/actions/ci-runner-preflight/runner-binding.mts";
import {
	asList,
	asObject,
	asText,
	type JsonValue,
	parseJson,
} from "../ci/attestation.mts";
import {
	boxCaptures,
	type Capture,
	mergeGroupJobLabels,
	type Scenario,
	triggersOn,
} from "../ci/label-capture.mts";
import { JOB_MATCHERS } from "../ci/pool-routing.mts";
import { mergeGroupRunsOn } from "../ci/route-runner.mts";

const ROOT = join(import.meta.dirname, "../..");
const WORKFLOWS = join(ROOT, ".github/workflows");
const MODEL = join(
	ROOT,
	".agents/skills/verify-ci-pool-routing/models/LabelCapture.cfg",
);

function modelSet(name: string): Set<string> {
	const line = new RegExp(`^\\s*${name} = \\{([^}]*)\\}`, "mu").exec(
		readFileSync(MODEL, "utf8"),
	);
	assert.ok(line, name);
	return new Set(
		[...(line[1] ?? "").matchAll(/"([^"]+)"/gu)].map((m) => m[1] ?? ""),
	);
}

function eventLabels(event: string): Set<string> {
	return new Set(
		[...currentWorkflows()]
			.filter(([, text]) => triggersOn(text, event))
			.flatMap(([name, text]) =>
				mergeGroupJobLabels(name, text, scenario(event)).flatMap(
					({ labels }) => labels,
				),
			),
	);
}

function routeLabels(): string[] {
	const labels = new Set([
		"ubuntu-24.04",
		"hobo",
		"hobo-trunk",
		"boat",
		"agent37",
	]);
	const walk = (value: JsonValue | undefined): void => {
		for (const entry of asList(value) ?? []) walk(entry);
		for (const [key, entry] of Object.entries(asObject(value) ?? {})) {
			const label = key === "runsOn" ? asText(entry) : undefined;
			if (label !== undefined) labels.add(label);
			walk(entry);
		}
	};
	walk(parseJson(readFileSync(join(ROOT, ".hobo/ci.json"), "utf8")));
	return [...labels].sort();
}

function scenario(event: string, routeRuntime = mergeGroupRunsOn): Scenario {
	const labels = [
		...new Set(routeLabels().map((label) => routeRuntime(label, event))),
	].sort();
	return {
		github: {
			"github.event_name": event,
			"github.ref":
				event === "merge_group"
					? "refs/heads/gh-readonly-queue/main/pr-1-0000000000000000000000000000000000000000"
					: "refs/pull/1/merge",
			"github.repository": "Hobo-Labs/HoBo",
			"github.head_ref": "",
			"github.base_ref": event === "merge_group" ? "" : "main",
		},
		labels,
		outputs: {
			"needs.route.steps.plan.outputs.privileged": [
				"",
				...labels.map((runner) => JSON.stringify([{ runner }])),
			],
		},
		jobResults: ["success", "failure", "skipped"],
		opaque: ["", "true", "false"],
	};
}

function currentWorkflows(): Map<string, string> {
	return new Map(
		readdirSync(WORKFLOWS)
			.filter((name) => name.endsWith(".yml"))
			.map((name) => [name, readFileSync(join(WORKFLOWS, name), "utf8")]),
	);
}

async function misbound(capture: Capture): Promise<boolean> {
	const page = JSON.stringify({
		jobs: [
			{
				name: capture.name,
				status: "in_progress",
				runner_name: capture.runner,
				labels: capture.labels,
			},
		],
	});
	const binding = await runnerBinding(
		{
			RUNNER_ENVIRONMENT: "self-hosted",
			RUNNER_NAME: capture.runner,
			GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
			GITHUB_RUN_ID: "47748965841",
			GITHUB_RUN_ATTEMPT: "1",
			GITHUB_TOKEN: "",
		},
		async () => ({ status: 200, body: page }),
	);
	return bindingExitCode(binding) === MISBOUND_EXIT_CODE;
}

async function rejectedCaptures(
	event: string,
	routeRuntime = mergeGroupRunsOn,
): Promise<Capture[]> {
	const queued = [...currentWorkflows()]
		.filter(([, text]) => triggersOn(text, event))
		.flatMap(([name, text]) =>
			mergeGroupJobLabels(name, text, scenario(event, routeRuntime)),
		);
	const captures = Object.values(JOB_MATCHERS).flatMap((matcher) =>
		boxCaptures(queued, matcher),
	);
	const rejected: Capture[] = [];
	for (const capture of captures)
		if (await misbound(capture)) rejected.push(capture);
	return rejected;
}

describe("merge-group label capture, emulated", () => {
	it("no merge-group job can reach a runner a pool registers with a GitHub-hosted label", async () => {
		const rejected = await rejectedCaptures("merge_group");
		assert.deepEqual(
			rejected.map(
				(capture) =>
					`${capture.workflow}:${capture.job} on ${capture.labels.join(",")}`,
			),
			[],
		);
	});

	it("reproduces the 2026-12-07 outage with a route runtime that keeps the hosted label", async () => {
		const rejected = await rejectedCaptures(
			"merge_group",
			(runner: string) => runner,
		);
		const names = new Set(rejected.map((capture) => capture.name));
		for (const observed of ["Lanes", "Lanes privileged"])
			assert.ok(
				names.has(observed),
				`${observed} not captured: ${[...names].join(", ")}`,
			);
		assert.ok(
			rejected.every(
				(capture) =>
					capture.runner.startsWith("hobo-local-") ||
					capture.labels.includes("ubuntu-24.04"),
			),
		);
	});

	it("still lets the box pool serve pull-request jobs", async () => {
		const queued = [...currentWorkflows()]
			.filter(([, text]) => triggersOn(text, "pull_request"))
			.flatMap(([name, text]) =>
				mergeGroupJobLabels(name, text, scenario("pull_request")),
			);
		assert.ok(boxCaptures(queued, JOB_MATCHERS.local).length > 0);
	});

	it("keeps the LabelCapture model's constants equal to the code", () => {
		const capture = modelSet("CaptureLabels");
		const hosted = modelSet("HostedImages");
		const selfHosted = modelSet("SelfHostedLabels");
		assert.deepEqual(
			[...capture].sort(),
			[
				...new Set(
					Object.values(JOB_MATCHERS).flatMap((matcher) => matcher.labelsAny),
				),
			].sort(),
		);
		for (const label of hosted) assert.ok(githubHostedOnly([label]), label);
		for (const label of selfHosted)
			assert.ok(!githubHostedOnly([label]), label);
		for (const [event, constant] of [
			["merge_group", "MergeGroupRequests"],
			["pull_request", "PullRequestRequests"],
		] as const) {
			const modelled = modelSet(constant);
			const missing = [...eventLabels(event)].filter(
				(label) => !modelled.has(label),
			);
			assert.deepEqual(missing, [], `${event} labels absent from ${constant}`);
			for (const label of modelled)
				assert.ok(hosted.has(label) || selfHosted.has(label), label);
		}
	});
});
