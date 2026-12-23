import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	main,
	parseRouteArgs,
	routeAnnotation,
	routeClass,
	TRUNK_EVENTS,
	workflowFile,
} from "../ci/route-runner.mts";
import {
	type RunnerRouting,
	readRunnerRouting,
} from "../ci/runner-routing.mts";

describe("the run's route class", () => {
	const pullRequest = (head: string | null, base: string) => ({
		pull_request: {
			head: { repo: head === null ? null : { full_name: head } },
			base: { repo: { full_name: base } },
		},
	});
	it("is trunk for trunk events, fork for another repository's pull request, else pr", () => {
		for (const event of TRUNK_EVENTS)
			assert.equal(routeClass(event, undefined), "trunk", event);
		assert.equal(
			routeClass(
				"pull_request",
				pullRequest("Hobo-Labs/HoBo", "hobo-labs/hobo"),
			),
			"pr",
		);
		assert.equal(
			routeClass("pull_request", pullRequest("someone/HoBo", "Hobo-Labs/HoBo")),
			"fork",
		);

		assert.equal(
			routeClass("pull_request", pullRequest(null, "Hobo-Labs/HoBo")),
			"fork",
		);
		assert.equal(routeClass("schedule", undefined), "trunk");
		assert.equal(routeClass("pull_request", undefined), "fork");
	});
});

const COMMITTED = readFileSync(
	new URL("../../.hobo/ci.json", import.meta.url),
	"utf8",
);

const withRouting = (
	change: (
		routing: { -readonly [K in keyof RunnerRouting]: RunnerRouting[K] },
	) => void,
) => {
	const project = JSON.parse(COMMITTED);
	change(project.runnerRouting);
	return JSON.stringify(project);
};

const labels = readRunnerRouting(COMMITTED)?.labels;
if (!labels) throw new Error("missing test labels");
const unread: typeof fetch = async () => {
	throw new Error("routing must not read anything here");
};

describe("the workflow routing entry point", () => {
	const env = {
		GITHUB_EVENT_NAME: "pull_request",
		GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
		GITHUB_TOKEN: "job-token",
	};
	it("keeps automatic runs on GitHub-hosted, in the outputs and the notice, without reading anything", async () => {
		const temp = mkdtempSync(join(tmpdir(), "hobo-route-automatic-"));
		const log = console.log;
		const lines: string[] = [];
		try {
			const output = join(temp, "outputs");
			writeFileSync(output, "");
			console.log = (...parts: unknown[]) => {
				lines.push(parts.map(String).join(" "));
			};
			const decision = await main(
				[],
				{ ...env, GITHUB_OUTPUT: output },
				{ routingConfig: COMMITTED, fetch: unread },
			);
			console.log = log;
			assert.deepEqual(
				[decision.tier, decision.runner, decision.refusedBy, decision.why],
				["github", labels.github, "none", "automatic"],
			);
			assert.match(readFileSync(output, "utf8"), /^runner=ubuntu-24\.04$/m);
			assert.deepEqual(
				lines.filter((line) => line.startsWith("::")),
				[
					`::notice title=hobo-ci-route::${JSON.stringify({ v: 3, workflow: "", tier: "github", runner: labels.github, why: "automatic", refusedBy: "none" })}`,
				],
			);
		} finally {
			console.log = log;
			rmSync(temp, { recursive: true, force: true });
		}
	});
	it("never dispatches to the fleet tier when a configured fleet label is also the paid label", async () => {
		const decision = await main([], env, {
			routingConfig: withRouting((policy) => {
				policy.labels = { ...policy.labels, fleet: labels.github };
			}),
			fetch: unread,
		});
		assert.deepEqual(
			[decision.tier, decision.runner],
			["github", labels.github],
		);
	});
	it("refuses a local pin when the pull request cannot be verified as same-repository", async () => {
		await assert.rejects(
			main(["--route=local"], env, { routingConfig: COMMITTED }),
			/cannot admit a fork/,
		);
		const decision = await main([], env, {
			routingConfig: COMMITTED,
			fetch: unread,
		});
		assert.deepEqual(
			[decision.tier, decision.runner],
			["github", labels.github],
		);
	});
	it("honors all explicit pins without reading anything and lets a run override a committed pin", async () => {
		for (const [mode, label] of [
			["fleet", "hobo"],
			["local", "hobo-local-host"],
			["github", "ubuntu-24.04"],
		]) {
			const decision = await main([`--route=${mode}`], env, {
				eventPayload: {
					pull_request: {
						head: { repo: { full_name: "Hobo-Labs/HoBo" } },
						base: { repo: { full_name: "Hobo-Labs/HoBo" } },
					},
				},
				routingConfig: withRouting((p) => {
					p.pin = "fleet";
				}),
				fetch: unread,
			});
			assert.equal(decision.runner, label);
			assert.equal(decision.why, "pinned");
		}
		const configured = await main([], env, {
			routingConfig: withRouting((p) => {
				p.pin = "github";
			}),
		});
		assert.equal(configured.tier, "github");
	});
	it("requires a valid checkout policy even for a pin", async () => {
		await assert.rejects(
			main(["--route", "github"], env, { routingConfig: "{}" }),
			/valid runnerRouting/,
		);
	});
	it("accepts only an explicit routing mode", () => {
		assert.equal(parseRouteArgs([]).route, "auto");
		assert.equal(parseRouteArgs(["--route", "fleet"]).route, "fleet");
		assert.throws(() => parseRouteArgs(["--route", "other"]));
	});
});
describe("the route notice", () => {
	it("is one line a workflow command cannot cut short", () => {
		const line = routeAnnotation(
			{
				tier: "fleet",
				runner: "100% down\nnext",
				reason: "",
				refusedBy: "none",
				why: "batch",
			},
			"hobo-ci.yml",
		);
		assert.doesNotMatch(line, /\n|\r/);
		assert.match(line, /^::notice title=hobo-ci-route::\{"v":3,/);
		assert.match(line, /100%25 down/);
		assert.match(line, /"refusedBy":"none"/);
	});

	it("names the workflow file the run belongs to", () => {
		assert.equal(
			workflowFile({
				GITHUB_WORKFLOW_REF:
					"Hobo-Labs/HoBo/.github/workflows/pricing-ci.yml@refs/pull/7/merge",
			}),
			"pricing-ci.yml",
		);
		assert.equal(
			workflowFile({ GITHUB_WORKFLOW: "HoBo CI Fabric" }),
			"HoBo CI Fabric",
		);
	});
});
