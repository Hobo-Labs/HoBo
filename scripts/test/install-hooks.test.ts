import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const installer = join(root, "scripts/dev/install-hooks.mts");

const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const inherited = new Set(["CI", "HOBO_SKIP_HOOKS", "NODE_OPTIONS"]);
const env = {
	...Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !inherited.has(name)),
	),
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_COUNT: "1",
	GIT_CONFIG_KEY_0: "core.untrackedCache",
	GIT_CONFIG_VALUE_0: "false",
};

function checkout(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-install-hooks-"));
	scratch.push(dir);
	assert.equal(
		spawnSync("git", ["init", "--quiet"], { cwd: dir, env }).status,
		0,
	);
	mkdirSync(join(dir, ".githooks"));
	return dir;
}

function install(cwd: string, extra: Record<string, string>) {
	return spawnSync(
		process.execPath,
		["--experimental-strip-types", installer],
		{ cwd, encoding: "utf8", env: { ...env, ...extra } },
	);
}

function hooksPath(repo: string): string {
	return spawnSync("git", ["config", "--get", "core.hooksPath"], {
		cwd: repo,
		encoding: "utf8",
		env,
	}).stdout.trim();
}

function localConfig(repo: string, ...args: string[]) {
	return spawnSync("git", ["config", "--local", ...args], {
		cwd: repo,
		env,
		encoding: "utf8",
	}).stdout.trim();
}

describe("workspace Git setup", () => {
	it("sets Git performance defaults once and respects overrides", () => {
		const repo = checkout();
		install(repo, {});
		assert.equal(localConfig(repo, "checkout.workers"), "0");
		assert.equal(localConfig(repo, "fetch.writeCommitGraph"), "true");
		assert.equal(localConfig(repo, "core.untrackedCache"), "");
		localConfig(repo, "checkout.workers", "2");
		install(repo, {});
		assert.equal(localConfig(repo, "--get-all", "checkout.workers"), "2");
	});

	it("creates a detached sparse review from a subdirectory without narrowing the original checkout", () => {
		const repo = checkout();
		const git = (cwd: string, ...args: string[]) =>
			execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
		for (const dir of [".githooks", "docs", "other", "lib[dev]", "libd"]) {
			mkdirSync(join(repo, dir), { recursive: true });
			writeFileSync(join(repo, dir, "sample"), dir);
		}
		git(repo, "add", ".");
		git(
			repo,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.org",
			"commit",
			"-qm",
			"fixture",
		);
		install(repo, {});
		const parent = mkdtempSync(join(tmpdir(), "hobo-review-"));
		scratch.push(parent);
		const dest = join(parent, "review tree");
		const docs = join(repo, "docs");
		const invalid = spawnSync(
			"git",
			["sparse-review", dest, "HEAD", "missing"],
			{ cwd: docs, env },
		);
		assert.notEqual(invalid.status, 0);
		assert.equal(existsSync(dest), false);
		git(
			docs,
			"sparse-review",
			relative(docs, dest),
			"HEAD",
			"docs",
			"lib[dev]",
		);
		assert.equal(
			git(dest, "rev-parse", "HEAD"),
			git(repo, "rev-parse", "HEAD"),
		);
		assert.equal(git(dest, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
		assert.equal(git(dest, "config", "--bool", "index.sparse"), "true");
		assert.equal(
			git(dest, "sparse-checkout", "list"),
			".githooks\ndocs\nlib[dev]",
		);
		assert.ok(existsSync(join(dest, "docs/sample")));
		assert.ok(existsSync(join(dest, "lib[dev]/sample")));
		assert.equal(existsSync(join(dest, "libd/sample")), false);
		assert.ok(existsSync(join(dest, ".githooks/sample")));
		assert.equal(existsSync(join(dest, "other/sample")), false);
		assert.ok(existsSync(join(repo, "other/sample")));
		git(repo, "worktree", "remove", dest);
	});

	it("starts a devcontainer twice without changing the chosen worker count", () => {
		const repo = checkout();
		for (const file of [
			".devcontainer/post-start.sh",
			"scripts/dev/setup-git-performance.sh",
		]) {
			mkdirSync(dirname(join(repo, file)), { recursive: true });
			copyFileSync(join(root, file), join(repo, file));
		}
		function start() {
			const result = spawnSync("bash", [".devcontainer/post-start.sh"], {
				cwd: repo,
				encoding: "utf8",
				env,
			});
			assert.equal(result.status, 0, result.stderr);
			return localConfig(repo, "--get-all", "checkout.workers");
		}
		assert.equal(start(), "0");
		assert.ok(localConfig(repo, "alias.sparse-review"));
		localConfig(repo, "alias.sparse-review", "status");
		localConfig(repo, "checkout.workers", "2");
		assert.equal(start(), "2");
		assert.equal(
			localConfig(repo, "--get-all", "alias.sparse-review"),
			"status",
		);
	});

	it("skips for HOBO_SKIP_HOOKS or CI set to 1, true, yes or on", () => {
		for (const optOut of [
			{ HOBO_SKIP_HOOKS: "1" },
			{ HOBO_SKIP_HOOKS: "on" },
			{ CI: "true" },
			{ CI: "YES" },
		]) {
			const repo = checkout();
			const result = install(repo, optOut);
			assert.equal(result.status, 0, result.stderr);
			assert.match(result.stdout, /skipped/u);
			assert.equal(hooksPath(repo), "", JSON.stringify(optOut));
		}
	});

	it("installs when they are 0, false or empty", () => {
		for (const value of [
			{ HOBO_SKIP_HOOKS: "0" },
			{ HOBO_SKIP_HOOKS: "" },
			{ CI: "false" },
			{ CI: "0" },
		]) {
			const repo = checkout();
			const result = install(repo, value);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(hooksPath(repo), ".githooks", JSON.stringify(value));
		}
	});
});
