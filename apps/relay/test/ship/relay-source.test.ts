import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	importerClosure,
	parseLockfile,
} from "../../../../scripts/lib/pnpm-lockfile.mts";
import { pinnedGitEnvironment } from "../../src/ship/pinned-git-source.js";
import {
	pnpmWorkspaceClosure,
	readRelaySource,
} from "../../src/ship/relay-source.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

let stagedCommitSha: string | undefined;

function stagedCommit(): string {
	stagedCommitSha ??= writeStagedCommit();
	return stagedCommitSha;
}

function writeStagedCommit(): string {
	const git = (args: readonly string[]) =>
		execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "fixture",
				GIT_AUTHOR_EMAIL: "fixture@example.invalid",
				GIT_COMMITTER_NAME: "fixture",
				GIT_COMMITTER_EMAIL: "fixture@example.invalid",
			},
		}).trim();
	return git([
		"commit-tree",
		git(["write-tree"]),
		"-p",
		git(["rev-parse", "HEAD"]),
		"-m",
		"relay source fixture",
	]);
}

describe("relay source inputs", () => {
	it("matches the repository's existing pnpm workspace dependency graph", () => {
		const lock = readFileSync(resolve(root, "pnpm-lock.yaml"), "utf8");
		const expected = [
			...importerClosure(parseLockfile(lock), [".", "apps/relay"]),
		].sort();
		expect(pnpmWorkspaceClosure(lock, [".", "apps/relay"])).toEqual(expected);
	});

	it("collects the pinned tree when invoked from inside the relay package", () => {
		const sha = stagedCommit();
		const source = readRelaySource(resolve(root, "apps/relay"), sha);
		const paths = new Set(source.files.map((file) => file.path));
		expect(source.commit).toBe(sha);
		expect(paths.has("pnpm-lock.yaml")).toBe(true);
		expect(paths.has("apps/relay/api/relay.ts")).toBe(true);
		expect(paths.has("packages/internal/core/kernel/src/index.ts")).toBe(true);
	});

	it("ignores inherited repository overrides and does not pass credentials to Git", () => {
		const sha = stagedCommit();
		const previousCommonDir = process.env.GIT_COMMON_DIR;
		const previousToken = process.env.GITHUB_TOKEN;
		try {
			process.env.GIT_COMMON_DIR = resolve(
				tmpdir(),
				`hobo-foreign-git-${randomUUID()}`,
			);
			process.env.GITHUB_TOKEN = "synthetic-github-credential";
			const env = pinnedGitEnvironment();
			expect(env.GIT_COMMON_DIR).toBeUndefined();
			expect(env.GITHUB_TOKEN).toBeUndefined();
			expect(env.GIT_ALLOW_PROTOCOL).toBe("");
			expect(readRelaySource(resolve(root, "apps/relay"), sha).commit).toBe(
				sha,
			);
		} finally {
			if (previousCommonDir === undefined) delete process.env.GIT_COMMON_DIR;
			else process.env.GIT_COMMON_DIR = previousCommonDir;
			if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
			else process.env.GITHUB_TOKEN = previousToken;
		}
	});

	it("refuses missing or escaping workspace dependencies", () => {
		const lock =
			"lockfileVersion: '9.0'\nimporters:\n  .:\n  packages/app:\n    dependencies:\n      bad:\n        version: link:../../../outside\n";
		expect(() => pnpmWorkspaceClosure(lock, ["packages/app"])).toThrow(
			/escapes/u,
		);
		expect(() =>
			pnpmWorkspaceClosure("lockfileVersion: '9.0'\nimporters:\n  .:\n", [
				"packages/app",
			]),
		).toThrow(/missing/u);
	});
});
