import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { evaluateExpression } from "../ci/attested-jobs.mts";
import { loadLanes } from "../ci/ci-lanes.mts";

type Step = {
	readonly name?: string;
	readonly uses?: string;
	readonly run?: string;
	readonly if?: string;
	readonly with?: Readonly<Record<string, string | boolean | number>>;
};

const root = join(import.meta.dirname, "..", "..");
const { parse } = await import(
	createRequire(import.meta.url).resolve("yaml", {
		paths: [join(root, "packages/internal/providers/ci/gh-actions")],
	})
);
const workflow = parse(
	readFileSync(join(root, ".github/workflows/stage-gate-s0.yml"), "utf8"),
);
const steps: readonly Step[] = workflow.jobs["stage-gate-s0"].steps;
const script = readFileSync(
	join(root, "scripts/ci/lanes/stage-gate-s0.sh"),
	"utf8",
);
const upload = steps.find(({ uses }) =>
	uses?.startsWith("actions/upload-artifact@"),
);

describe("the nightly S0 stage gate", () => {
	it("runs on a schedule and on dispatch, never for a pull request or merge group", () => {
		assert.deepEqual(Object.keys(workflow.on).sort(), [
			"schedule",
			"workflow_dispatch",
		]);
		const lane = loadLanes(join(root, "scripts/ci/lanes")).find(
			({ id }) => id === "stage-gate-s0",
		);
		assert.deepEqual(lane?.events, []);
		assert.ok(
			steps.some(({ run }) => run === "bash scripts/ci/lanes/stage-gate-s0.sh"),
		);
	});

	it("holds no credential beyond reading the repository", () => {
		assert.deepEqual(workflow.permissions, { contents: "read" });
		assert.equal(workflow.jobs["stage-gate-s0"].permissions, undefined);
		assert.doesNotMatch(JSON.stringify(workflow), /secrets\./u);
	});

	it("builds, always runs the gate, and fails when either one fails", () => {
		const stubs = `
pnpm() { echo "pnpm $*"; return "$BUILD_EXIT"; }
node() { echo "node $*"; return "$GATE_EXIT"; }
`;
		for (const [build, gate] of [
			[0, 0],
			[1, 0],
			[0, 3],
			[1, 1],
		] as const) {
			const run = spawnSync("bash", ["-c", `${stubs}\n${script}`], {
				encoding: "utf8",
				env: {
					PATH: process.env.PATH ?? "",
					BUILD_EXIT: String(build),
					GATE_EXIT: String(gate),
				},
			});
			const [first, second, ...rest] = run.stdout.trim().split("\n");
			assert.match(first ?? "", /^pnpm exec turbo run build /u);
			assert.match(second ?? "", /^node tools\/stage-gate\/.* run s0 --out /u);
			assert.deepEqual(rest, []);
			assert.equal(run.status, gate || build);
		}
	});

	it("uploads the record the lane wrote when the gate passes, fails or runs out of time", () => {
		const out = /run s0 --out (\S+)/u.exec(script)?.[1];
		assert.ok(out);
		assert.equal(upload?.with?.path, out);
		assert.equal(upload?.with?.["if-no-files-found"], "error");
		for (const [failed, cancelled] of [
			[false, false],
			[true, false],
			[false, true],
		] as const)
			assert.equal(
				evaluateExpression(
					(upload?.if ?? "").replace(/^\$\{\{|\}\}$/gu, ""),
					() => null,
					new Map([
						["success", !failed && !cancelled],
						["failure", failed],
						["always", true],
						["cancelled", cancelled],
					]),
				),
				true,
			);
	});

	it("restores no Turbo cache, so every check runs", () => {
		assert.ok(!steps.some(({ uses }) => uses?.includes("turbo-cache")));
	});
});
