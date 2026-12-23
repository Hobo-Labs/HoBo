import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gitEnvironment } from "../ci/local-attest.mts";
import { selectTests, type WholeSelection } from "../lib/test-request.mts";

describe("test requests", () => {
	it("tells an empty category from a change that touches none of its tests", () => {
		const whole = { scope: "whole", category: "chaos" } as const;
		const changed = {
			scope: "changed",
			category: "chaos",
			files: new Set(["docs/a.md"]),
		} as const;
		assert.equal(selectTests(whole, []).kind, "empty");
		assert.equal(selectTests(changed, []).kind, "empty");
		assert.equal(selectTests(changed, ["a.test.ts"]).kind, "unchanged");
		assert.deepEqual(selectTests(whole, ["a.test.ts"]), {
			kind: "tests",
			files: ["a.test.ts"],
		});
		// @ts-expect-error
		const unchanged: WholeSelection["kind"] = "unchanged";
		assert.equal(unchanged, "unchanged");
	});

	it("fails the runner when the category it was asked for has no test", () => {
		const dir = mkdtempSync(join(tmpdir(), "empty-category-"));
		try {
			const env = gitEnvironment();
			assert.equal(
				spawnSync("git", ["init", "-q"], { cwd: dir, env }).status,
				0,
			);
			const run = spawnSync(
				process.execPath,
				[
					join(import.meta.dirname, "../dev/run-tests.ts"),
					"--category=chaos",
					"--final",
				],
				{ cwd: dir, env, encoding: "utf8" },
			);
			assert.equal(run.status, 1, run.stdout);
			assert.match(run.stderr, /--category=chaos selects no test/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
