import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

const helper = pathToFileURL(
	join(import.meta.dirname, "../../test/setup/isolated-git-environment.ts"),
).href;
const scratch = mkdtempSync(join(tmpdir(), "hobo-isolated-git-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const FIXTURE = `
import { execFileSync } from "node:child_process";
const git = (...args) => execFileSync("git", args, { cwd: process.argv[2] });
git("init", "--quiet");
git("config", "user.name", "Leaked Fixture");
git("config", "user.email", "leaked@example.invalid");
git("commit", "--quiet", "--allow-empty", "-m", "fixture");
`;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function outerRepository(directory: string): string {
	const outer = join(directory, "outer");
	mkdirSync(outer, { recursive: true });
	git(outer, "init", "--quiet");
	git(outer, "config", "user.name", "Outer Owner");
	git(outer, "config", "user.email", "owner@example.invalid");
	git(outer, "commit", "--quiet", "--allow-empty", "-m", "outer");
	return outer;
}

function repositoryState(cwd: string) {
	return {
		config: readFileSync(join(cwd, ".git", "config"), "utf8"),
		refs: git(cwd, "for-each-ref"),
		head: git(cwd, "rev-parse", "HEAD"),
	};
}

function runFixtureInHook(label: string, imports: string) {
	const directory = join(scratch, label);
	const outer = outerRepository(directory);
	const own = join(directory, "own");
	mkdirSync(own);
	const script = join(directory, "fixture.mts");
	writeFileSync(script, imports + FIXTURE);
	const before = repositoryState(outer);
	const run = spawnSync(
		process.execPath,
		["--experimental-strip-types", "--no-warnings", script, own],
		{
			encoding: "utf8",
			env: {
				...process.env,
				GIT_DIR: join(outer, ".git"),
				GIT_COMMON_DIR: join(outer, ".git"),
				GIT_WORK_TREE: outer,
				GIT_INDEX_FILE: join(outer, ".git", "index"),
			},
		},
	);
	assert.equal(run.status, 0, run.stderr);
	return { before, after: repositoryState(outer), own };
}

describe("a git fixture started from a git hook", () => {
	it("leaves the outer repository's config and refs alone and commits to its own", () => {
		const { before, after, own } = runFixtureInHook(
			"isolated",
			`import ${JSON.stringify(helper)};`,
		);
		assert.deepEqual(after, before);
		assert.equal(git(own, "log", "--format=%an"), "Leaked Fixture");
	});

	it("rewrites the outer repository without the shared module", () => {
		const { before, after, own } = runFixtureInHook("inherited", "");
		assert.notEqual(after.head, before.head);
		assert.match(after.config, /Leaked Fixture/u);
		assert.equal(existsSync(join(own, ".git")), false);
	});
});
