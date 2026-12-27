import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	ciCallers,
	reachedCommands,
	unattendedLanes,
	unreachedCommandFindings,
	workflowStartsUnattended,
} from "../checks/unreached-commands.mts";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree("**/package.json");

const callers = ciCallers();
const rootScripts: Record<string, string> = JSON.parse(
	readFileSync("package.json", "utf8"),
).scripts;

describe("root checks that no lane runs", () => {
	it("refuses a planted command and accepts it once a reason is declared", () => {
		const scripts = {
			...rootScripts,
			"test:planted": "node scripts/planted.mts",
		};
		assert.deepEqual(unreachedCommandFindings(scripts, callers).refused, [
			"test:planted: no workflow or CI lane runs this command",
		]);
		const only = { "test:planted": "node scripts/planted.mts" };
		assert.deepEqual(
			unreachedCommandFindings(only, [], { "test:planted": "needs a phone" }),
			{ refused: [], leftover: [] },
		);
		assert.equal(
			unreachedCommandFindings(only, [], { "test:planted": " " }).refused
				.length,
			1,
		);
	});

	it("reports a reason for a command that CI runs or that is gone", () => {
		assert.deepEqual(
			unreachedCommandFindings(
				{ "test:run": "node run.mts" },
				["pnpm run test:run"],
				{ "test:run": "slow", "test:gone": "slow" },
			),
			{
				refused: [],
				leftover: [
					"test:run: declared local-only, but CI already runs it",
					"test:gone: declared local-only, but package.json has no such command",
				],
			},
		);
	});

	it("follows the ways a lane starts a root command", () => {
		const scripts = {
			"test:nested": "pnpm run test:inner && node --run test:last",
			"test:inner": "node inner.mts",
			"test:last": "node last.mts",
			"test:direct": "sh scripts/dev/with-pinned-node.sh node direct.mts --all",
			"test:part": "node direct.mts",
			"test:tasks": "pnpm exec turbo run test:tasks --concurrency=100%",
			"test:other-tasks": "turbo run test:other-tasks",
			"test:root-task": "node root-task.mts",
			"test:comment": "node comment.mts",
		};
		assert.deepEqual(
			[
				...reachedCommands(scripts, [
					"timeout 5m pnpm run test:nested",
					"timeout 5m node direct.mts --all",
					'pnpm exec turbo run build test:tasks "${filters[@]}" --continue',
					"//#test:root-task",
					"# pnpm run test:comment",
				]),
			].sort(),
			[
				"test:direct",
				"test:inner",
				"test:last",
				"test:nested",
				"test:root-task",
				"test:tasks",
			],
		);
	});
});

describe("what CI starts without a person", () => {
	const flow = (on: string) => `name: A flow\non:\n${on}\njobs:\n  a:\n`;

	it("refuses a workflow that starts only by hand, on a call, or for other branches and tags", () => {
		for (const on of [
			"  workflow_dispatch:\n",
			"  workflow_call:\n    inputs: {}\n",
			'  push:\n    branches:\n      - "fleet/**"\n  workflow_dispatch:\n',
			'  push:\n    tags:\n      - "v*"\n',
			"  push:\n    branches: [release]\n    paths:\n      - main\n",
		])
			assert.equal(workflowStartsUnattended(flow(on)), false, on);
	});

	it("accepts a pull request, merge group, schedule or push to main", () => {
		for (const on of [
			"  pull_request:\n",
			"  merge_group:\n    branches: [main]\n",
			'  # why\n  schedule:\n    - cron: "1 2 * * *"\n  workflow_dispatch:\n',
			"  workflow_run:\n    workflows: [CI]\n",
			"  push:\n    branches: [main]\n",
			"  push:\n    branches:\n      - release\n      - main\n",
			"  push:\n    paths:\n      - a\n",
		])
			assert.equal(workflowStartsUnattended(flow(on)), true, on);
	});

	it("counts a lane by its events, or by the workflow that runs it on a schedule", () => {
		const lanes = [
			{ id: "gate", events: ["pull_request"] },
			{ id: "manual", events: ["workflow_dispatch"] },
			{ id: "nightly", events: [] },
			{ id: "deep-tests", events: ["workflow_dispatch"] },
		];
		const ids = (workflows: string[]) =>
			unattendedLanes(lanes, workflows).map(({ id }) => id);
		assert.deepEqual(ids([]), ["gate", "deep-tests"]);
		assert.deepEqual(ids(["run: bash scripts/ci/lanes/nightly.sh"]), [
			"gate",
			"nightly",
			"deep-tests",
		]);
	});

	it("leaves out only callers that CI has", () => {
		const automatic = ciCallers({ unattended: true });
		assert.ok(automatic.every((caller) => callers.includes(caller)));
		assert.ok(automatic.length < callers.length);
	});
});
