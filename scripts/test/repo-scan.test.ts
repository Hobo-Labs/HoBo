import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { repoScanFailures } from "../ci/repo-scan.mts";
import { localHistory, staleBase } from "../ci/stale-base.mts";
import { gitEnvironment } from "../lib/pins-git-core.ts";

const SCAN = "test/fixture-paths-at-root.test.ts";
const SOURCE = "apps/cli/src/source.ts";
const scanAllowing = (allowed: readonly string[]) => `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
test("every allowance has its literal", () => {
	const source = readFileSync(${JSON.stringify(SOURCE)}, "utf8");
	for (const literal of ${JSON.stringify(allowed)}) assert.ok(source.includes(literal));
});
`;

describe("whole-tree tests on a merged tree", () => {
	let dir = "";
	const scans = { vitest: [], node: [SCAN] };
	const git = (...args: string[]) =>
		execFileSync(
			"git",
			["-c", "user.name=lane", "-c", "user.email=lane@localhost", ...args],
			{ cwd: dir, encoding: "utf8", env: gitEnvironment() },
		).trim();
	const commit = (from: string, files: Readonly<Record<string, string>>) => {
		if (from) git("checkout", "--quiet", "--detach", from);
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), text);
		}
		git("add", "--all");
		git("commit", "--quiet", "-m", "change");
		return git("rev-parse", "HEAD");
	};
	const failuresAt = (revision: string) => {
		git("checkout", "--quiet", "--detach", revision);
		return repoScanFailures(dir, scans);
	};
	before(() => {
		dir = mkdtempSync(join(tmpdir(), "hobo-repo-scan-"));
		git("init", "--quiet", "--initial-branch=main");
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	it("fails the merged tree when each side passes alone and nothing else overlaps", () => {
		const fork = commit("", {
			"pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n',
			"apps/cli/package.json": '{"name":"@hobo/cli"}\n',
			[SOURCE]: "one\ntwo\n",
			[SCAN]: scanAllowing(["one"]),
		});
		const base = commit(fork, { [SOURCE]: "one\n" });
		const pull = commit(fork, { [SCAN]: scanAllowing(["one", "two"]) });
		assert.deepEqual(failuresAt(base), []);
		assert.deepEqual(failuresAt(pull), []);
		const tree = git("merge-tree", "--write-tree", base, pull);
		const group = git("commit-tree", tree, "-p", base, "-m", "group");
		assert.deepEqual(staleBase(localHistory(dir), base, pull, group), {
			refusals: [],
			shared: [],
		});
		assert.match(failuresAt(group).join(), /fixture-paths-at-root.*exit 1/u);
	});

	it("fails when a listed test is missing or none is listed", () => {
		assert.deepEqual(
			repoScanFailures(dir, { vitest: ["test/gone.test.ts"], node: [SCAN] }),
			["test/gone.test.ts is listed but missing"],
		);
		assert.equal(repoScanFailures(dir, { vitest: [], node: [] }).length, 1);
	});
});
