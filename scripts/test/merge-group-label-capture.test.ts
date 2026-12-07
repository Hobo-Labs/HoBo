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

function scenario(event: string): Scenario {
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
		labels: routeLabels(),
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
	workflows: ReadonlyMap<string, string>,
	event: string,
): Promise<Capture[]> {
	const queued = [...workflows]
		.filter(([, text]) => triggersOn(text, event))
		.flatMap(([name, text]) =>
			mergeGroupJobLabels(name, text, scenario(event)),
		);
	const captures = Object.values(JOB_MATCHERS).flatMap((matcher) =>
		boxCaptures(queued, matcher),
	);
	const rejected: Capture[] = [];
	for (const capture of captures)
		if (await misbound(capture)) rejected.push(capture);
	return rejected;
}

function jobBlock(text: string, job: string): [number, number] {
	const start = text.indexOf(`\n  ${job}:\n`);
	assert.notEqual(start, -1, job);
	const next = text.slice(start + 1).search(/\n {2}[\w-]+:\n/u);
	return [start, next === -1 ? text.length : start + 1 + next];
}

function setRunsOn(text: string, job: string, runsOn: string): string {
	const [start, end] = jobBlock(text, job);
	const block = text
		.slice(start, end)
		.replace(/\n {4}runs-on: .*\n/u, `\n    runs-on: ${runsOn}\n`);
	return text.slice(0, start) + block + text.slice(end);
}

function beforeTheFix(
	workflows: ReadonlyMap<string, string>,
): Map<string, string> {
	const reverted = new Map(workflows);
	const edit = (name: string, change: (text: string) => string) =>
		reverted.set(name, change(reverted.get(name) ?? ""));
	for (const name of reverted.keys())
		edit(name, (text) =>
			text
				.replace(
					/\$\{\{ github\.event_name == 'merge_group' && steps\.route\.outputs\.(\w+) == 'ubuntu-24\.04' && 'ubuntu-26\.04' \|\| steps\.route\.outputs\.\1 \}\}/gu,
					"${{ steps.route.outputs.$1 }}",
				)
				.replaceAll(
					"github.event_name == 'merge_group' && 'ubuntu-26.04' || needs.relay-",
					"needs.relay-",
				),
		);
	edit("release-hobo-pr.yml", (text) =>
		setRunsOn(
			setRunsOn(text, "release-integration", "ubuntu-24.04"),
			"release-integration-gate",
			"ubuntu-24.04",
		),
	);
	edit("release-hobo.yml", (text) =>
		setRunsOn(
			setRunsOn(text, "route", "ubuntu-24.04"),
			"release-pr-gate",
			"ubuntu-24.04",
		),
	);
	return reverted;
}

describe("merge-group label capture, emulated", () => {
	it("no merge-group job can reach a runner a pool registers with a GitHub-hosted label", async () => {
		const rejected = await rejectedCaptures(currentWorkflows(), "merge_group");
		assert.deepEqual(
			rejected.map(
				(capture) =>
					`${capture.workflow}:${capture.job} on ${capture.labels.join(",")}`,
			),
			[],
		);
	});

	it("reproduces the 2026-12-07 outage on the workflows before the fix", async () => {
		const rejected = await rejectedCaptures(
			beforeTheFix(currentWorkflows()),
			"merge_group",
		);
		const names = new Set(rejected.map((capture) => capture.name));
		for (const observed of [
			"PR impact plan",
			"Scripts tests",
			"HoBo release integration shard",
			"Pages browser-wit build (hobo runner)",
			"actions lock",
		])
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
