import assert from "node:assert/strict";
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
	});

	it("holds no credential beyond reading the repository", () => {
		assert.deepEqual(workflow.permissions, { contents: "read" });
		assert.equal(workflow.jobs["stage-gate-s0"].permissions, undefined);
		assert.doesNotMatch(JSON.stringify(workflow), /secrets\./u);
	});

	it("builds the packages before it runs the whole gate", () => {
		assert.ok(
			steps.some(({ run }) => run === "bash scripts/ci/lanes/stage-gate-s0.sh"),
		);
		const build = script.indexOf('turbo run build --filter "./packages/**"');
		const gate = script.indexOf("tools/stage-gate/dist/cli.js run s0 --out ");
		assert.ok(build >= 0 && build < gate);
	});

	it("uploads the record the lane wrote when the gate passes or fails", () => {
		const out = /run s0 --out (\S+)/u.exec(script)?.[1];
		assert.ok(out);
		assert.equal(upload?.with?.path, out);
		assert.equal(upload?.with?.["if-no-files-found"], "error");
		for (const failed of [false, true])
			assert.equal(
				evaluateExpression(
					(upload?.if ?? "").replace(/^\$\{\{|\}\}$/gu, ""),
					() => null,
					new Map([
						["success", !failed],
						["failure", failed],
						["always", true],
						["cancelled", false],
					]),
				),
				true,
			);
	});

	it("restores no Turbo cache, so every check runs", () => {
		assert.ok(!steps.some(({ uses }) => uses?.includes("turbo-cache")));
	});
});
