import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { gitRevParse } from "../release/compute-release-version.mts";

describe("compute-release-version commit resolution", () => {
	let repo = "";
	let head = "";

	before(() => {
		repo = mkdtempSync(join(tmpdir(), "hobo-release-rev-parse-"));
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
		git("init", "--quiet");
		git(
			"-c",
			"user.name=HoBo",
			"-c",
			"user.email=hobo@example.invalid",
			"commit",
			"--quiet",
			"--allow-empty",
			"--message=base",
		);
		head = git("rev-parse", "HEAD");
	});

	after(() => {
		rmSync(repo, { recursive: true, force: true });
	});

	it("resolves a revision to exactly one commit sha", () => {
		assert.equal(gitRevParse("HEAD", repo), head);
		assert.equal(gitRevParse(head, repo), head);
	});

	it("refuses a revision that starts with a dash instead of reading it as an option", () => {
		assert.throws(
			() => gitRevParse("--all", repo),
			/git rev-parse --all failed/,
		);
	});
});
