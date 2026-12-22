import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	parseWorkspaceMap,
	REPO_ROOT,
	readWorkspaceMap,
} from "../lib/workspace-packages.mts";

describe("pnpm workspace settings", () => {
	it("reads quoted and plain entries of one setting only", () => {
		const yaml = [
			"packages:",
			'  - "apps/*"',
			"overrides:",
			'  "a>b@1.0.0": "npm:c@2.0.0"',
			'  plain: "-"',
			"",
			"patchedDependencies:",
			"  d: patches/d.patch",
		].join("\n");
		assert.deepEqual(parseWorkspaceMap(yaml, "overrides"), {
			"a>b@1.0.0": "npm:c@2.0.0",
			plain: "-",
		});
		assert.deepEqual(parseWorkspaceMap(yaml, "patchedDependencies"), {
			d: "patches/d.patch",
		});
		assert.deepEqual(parseWorkspaceMap(yaml, "absent"), {});
	});

	it("rejects an entry it cannot read", () => {
		assert.throws(
			() => parseWorkspaceMap("overrides:\n  a:\n    b: c\n", "overrides"),
			/cannot read/u,
		);
	});

	it("keeps every pnpm setting out of package.json", () => {
		const manifest = JSON.parse(
			readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
		);
		assert.equal(manifest.pnpm, undefined);
		assert.ok(Object.keys(readWorkspaceMap(REPO_ROOT, "overrides")).length > 0);
		for (const patch of Object.values(
			readWorkspaceMap(REPO_ROOT, "patchedDependencies"),
		))
			assert.ok(existsSync(join(REPO_ROOT, patch)), patch);
	});
});
