import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	ciCallers,
	reachedCommands,
	unreachedCommandFindings,
} from "../checks/unreached-commands.mts";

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
