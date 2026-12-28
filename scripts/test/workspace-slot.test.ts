import assert from "node:assert/strict";
import { it } from "node:test";
import { packageDirFor, workspaceSlotFor } from "../lib/workspace-packages.mts";

it("keeps a container out of scope even when its child manifest is absent", () => {
	const globs = ["tools/*", "tools/group/pkg-*"];
	const manifests = new Set(["tools/group/package.json"]);
	const lookup = { globs, exists: (file: string) => manifests.has(file) };
	const path = "tools/group/pkg-a/test/index.ts";
	assert.equal(packageDirFor(path, lookup), undefined);
	assert.equal(workspaceSlotFor("tools/group/docs/file", globs), undefined);
	manifests.add("tools/group/pkg-a/package.json");
	assert.equal(packageDirFor(path, lookup), "tools/group/pkg-a");
	globs.reverse();
	assert.equal(packageDirFor(path, lookup), "tools/group/pkg-a");
	manifests.delete("tools/group/pkg-a/package.json");
	assert.equal(packageDirFor(path, lookup), undefined);
	globs.shift();
	assert.equal(packageDirFor(path, lookup), "tools/group");
});

it("normalizes path separators and matches only complete segments", () => {
	const globs = ["./packages/*", "apps/cli"];
	assert.equal(
		workspaceSlotFor("packages\\sdk\\test.ts", globs),
		"packages/sdk",
	);
	assert.equal(workspaceSlotFor("packages/.cache/test.ts", globs), undefined);
	assert.equal(workspaceSlotFor("apps/client/index.ts", globs), undefined);
	assert.equal(workspaceSlotFor("apps/cli", globs), "apps/cli");
	assert.equal(workspaceSlotFor("apps", globs), undefined);
});

it("resolves the CI app and its nested projects", () => {
	for (const dir of ["apps/ci", "apps/ci/cli", "apps/ci/platform"]) {
		assert.equal(packageDirFor(`${dir}/src/index.ts`), dir);
	}
});
