import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadLanes } from "../ci/ci-lanes.mts";

type Step = {
	readonly run?: string;
	readonly if?: string;
	readonly "continue-on-error"?: boolean;
};

const root = join(import.meta.dirname, "..", "..");
const { parse } = await import(
	createRequire(import.meta.url).resolve("yaml", {
		paths: [join(root, "packages/internal/providers/ci/gh-actions")],
	})
);
const workflow = parse(
	readFileSync(join(root, ".github/workflows/native-supervisor.yml"), "utf8"),
);
const steps: readonly Step[] = workflow.jobs["native-supervisor"].steps;
const script = readFileSync(
	join(root, "scripts/ci/lanes/native-supervisor.sh"),
	"utf8",
);

function lane(exits: Readonly<Record<string, number>>) {
	const stubs = `
systemctl() { echo "systemctl $*"; return ${exits.manager ?? 0}; }
pnpm() {
  echo "pnpm $*"
  case "$*" in
    *"turbo run build"*) return ${exits.build ?? 0} ;;
    *) return ${exits.suite ?? 0} ;;
  esac
}
`;
	const run = spawnSync("bash", ["-c", `${stubs}\n${script}`], {
		encoding: "utf8",
		env: { PATH: process.env.PATH ?? "" },
	});
	return { status: run.status, commands: run.stdout.trim().split("\n") };
}

describe("the nightly native supervisor lane", () => {
	it("runs on a schedule and on dispatch, never for a pull request or merge group", () => {
		assert.deepEqual(Object.keys(workflow.on).sort(), [
			"schedule",
			"workflow_dispatch",
		]);
		const found = loadLanes(join(root, "scripts/ci/lanes")).find(
			({ id }) => id === "native-supervisor",
		);
		assert.deepEqual(found?.events, []);
	});

	it("holds no credential beyond reading the repository", () => {
		assert.deepEqual(workflow.permissions, { contents: "read" });
		assert.equal(workflow.jobs["native-supervisor"].permissions, undefined);
		assert.doesNotMatch(JSON.stringify(workflow), /secrets\./u);
	});

	it("asks for a machine with systemd and starts its user manager before the lane", () => {
		assert.deepEqual(workflow.jobs["relay-native-supervisor"].with, {
			github: "ubuntu-latest",
		});
		const manager = steps.findIndex(({ run }) =>
			run?.includes('systemctl start "user@$(id -u).service"'),
		);
		const suite = steps.findIndex(
			({ run }) => run === "bash scripts/ci/lanes/native-supervisor.sh",
		);
		assert.ok(manager >= 0 && manager < suite);
	});

	it("skips no step and ignores no failure", () => {
		for (const step of steps) {
			assert.equal(step.if, undefined);
			assert.equal(step["continue-on-error"], undefined);
		}
	});

	it("builds the CLI, runs the native suite, and fails when any part fails", () => {
		const passed = lane({});
		assert.equal(passed.status, 0);
		assert.equal(passed.commands.length, 3);
		assert.match(
			passed.commands[2] ?? "",
			/@hobo\/cli exec vitest run --config vitest\.native\.config\.ts$/u,
		);
		assert.deepEqual(
			[lane({ manager: 1 }), lane({ build: 2 }), lane({ suite: 3 })].map(
				({ status, commands }) => [status, commands.length],
			),
			[
				[1, 1],
				[2, 2],
				[3, 3],
			],
		);
	});
});
