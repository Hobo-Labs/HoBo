import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";

import { checkPrScope } from "../checks/pr-scope.mts";

const root = join(import.meta.dirname, "../..");
const env = {
	PATH: process.env.PATH,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.invalid",
	GIT_COMMITTER_NAME: "fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const scratch = mkdtempSync(join(tmpdir(), "hobo-pr-scope-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function fixture() {
	const cwd = mkdtempSync(join(scratch, "repo-"));
	function git(...args: string[]) {
		execFileSync("git", args, { cwd, env, stdio: "pipe" });
	}
	function write(path: string, text = "change") {
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), text);
	}
	function check(
		event: string,
		extra: Readonly<Record<string, string>>,
		...args: string[]
	) {
		return spawnSync(
			process.execPath,
			[join(root, "scripts/dev/run-relevant-checks.ts"), ...args],
			{
				cwd,
				env: { ...env, ...extra, GITHUB_EVENT_NAME: event },
				encoding: "utf8",
			},
		);
	}
	git("init", "-q", "-b", "main");
	write(
		"pnpm-workspace.yaml",
		readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
	);
	for (const dir of ["packages/core", "apps/cli", "apps/site", first, second]) {
		write(`${dir}/package.json`, "{}");
		write(`${dir}/src/file.ts`, "initial");
	}
	git("add", ".");
	git("commit", "-qm", "base");
	git("switch", "-qc", "layer");
	function sha(ref: string) {
		return execFileSync("git", ["rev-parse", ref], {
			cwd,
			env,
			encoding: "utf8",
		}).trim();
	}
	return { cwd, git, write, check, sha };
}

const first = "packages/internal/providers/cloud/first";
const second = "packages/internal/providers/cloud/second";

describe("lint:pr-scope", () => {
	it("counts moves across nested siblings and ignores shared files and unstaged work", () => {
		const { cwd, git, write } = fixture();
		write("docs/guide.md");
		write("pnpm-lock.yaml");
		write(`${first}/fixtures/app/package.json`, "{}");
		write(`${first}/test/a.ts`);
		git("add", ".");
		write("apps/site/src/file.ts");
		assert.equal(checkPrScope(true, "main", cwd), undefined);
		git("mv", `${first}/src/file.ts`, `${second}/src/moved file.ts`);
		assert.match(
			checkPrScope(true, undefined, cwd) ?? "",
			/2 workspace packages/u,
		);
	});

	it("counts removed and new workspaces when the workspace list changes", () => {
		const { cwd, git, write } = fixture();
		git("rm", "-qr", "apps/site");
		write("pnpm-workspace.yaml", 'packages:\n  - "new/*"\n');
		write("new/client/package.json", "{}");
		git("add", ".");
		write("pnpm-workspace.yaml", "packages:\n  - apps/*\n");
		const result = checkPrScope(true, "main", cwd);
		assert.ok(result?.includes("apps/site") && result.includes("new/client"));
	});

	it("counts earlier commits only above the layer base", () => {
		const { cwd, git, write } = fixture();
		write(`${first}/src/file.ts`);
		git("commit", "-qam", "foundation");
		git("branch", "foundation");
		write("apps/cli/src/file.ts");
		git("add", ".");
		assert.match(checkPrScope(true, "main", cwd) ?? "", /PR changes/u);
		assert.equal(checkPrScope(true, "foundation", cwd), undefined);
		git("commit", "-qm", "consumer");
		assert.match(checkPrScope(false, "main", cwd) ?? "", /PR changes/u);
		assert.equal(checkPrScope(false, "foundation", cwd), undefined);
		assert.throws(() => checkPrScope(false, "missing", cwd));
	});

	it("excludes incoming changes when merging the base into a pushed layer", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "layer");
		git("switch", "-q", "main");
		write("apps/site/src/file.ts");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "trunk");
		git("switch", "-q", "layer");
		git("merge", "--no-commit", "main");
		assert.equal(checkPrScope(true, "main", cwd), undefined);
		write(`${first}/src/file.ts`);
		git("add", ".");
		assert.match(checkPrScope(true, "main", cwd) ?? "", /PR changes/u);
	});

	it("keeps a retargeted layer isolated after the parent is squash-merged", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "contract");
		git("branch", "contract");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "consumer");
		git("switch", "-q", "main");
		git("merge", "--squash", "contract");
		git("commit", "-qm", "squash");
		git("switch", "-q", "layer");
		git("merge", "--no-commit", "main");
		assert.equal(checkPrScope(true, "main", cwd), undefined);
		git("commit", "-qm", "update base");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
	});

	it("keeps a folded layer isolated after the parent below it is squash-merged", () => {
		const { cwd, git, write } = fixture();
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "parent");
		git("branch", "parent");
		write(`${first}/src/file.ts`);
		git("commit", "-qam", "layer");
		git("switch", "-qc", "upper");
		write(`${second}/src/file.ts`);
		git("commit", "-qam", "upper");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "upper");
		git("switch", "-q", "main");
		git("merge", "--squash", "parent");
		git("commit", "-qm", "squash");
		git("switch", "-q", "layer");
		git("merge", "--no-commit", "main");
		assert.equal(checkPrScope(true, "main", cwd), undefined);
		git("commit", "-qm", "update base");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
	});

	it("skips a bottom layer already squash-merged into the base under a folded stack", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "contract");
		git("branch", "contract");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "consumer");
		git("switch", "-qc", "upper");
		write("apps/site/src/file.ts");
		git("commit", "-qam", "site");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "upper");
		git("switch", "-q", "main");
		git("merge", "--squash", "contract");
		git("commit", "-qm", "squash");
		git("switch", "-q", "layer");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
		git("merge", "--no-commit", "main");
		assert.equal(checkPrScope(true, "main", cwd), undefined);
		git("commit", "-qm", "update base");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
	});

	it("still counts a bottom layer whose squash on the base differs from it", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "contract");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "consumer");
		git("switch", "-qc", "upper");
		write("apps/site/src/file.ts");
		git("commit", "-qam", "site");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "upper");
		git("switch", "-q", "main");
		write("packages/core/src/file.ts", "other");
		git("commit", "-qam", "unrelated core change");
		git("switch", "-q", "layer");
		assert.match(
			checkPrScope(false, "main", cwd) ?? "",
			/Folded layer HEAD changes span 2 workspace packages/u,
		);
	});

	for (const registered of [false, true]) {
		it(`checks a folded layer with a nested package registered ${registered ? "before" : "after"} it`, () => {
			const { cwd, git, write, sha } = fixture();
			const manifest = "apps/ci/cli/package.json";
			write("apps/ci/package.json", "{}");
			if (registered) write(manifest, "{}");
			git("add", ".");
			git("commit", "-qm", "initial layout");
			git("branch", "-f", "main");
			write("docs/guide.md");
			git("add", ".");
			git("commit", "-qm", "guide");
			git("switch", "-qc", "layout");
			write("apps/ci/src/app.ts");
			write("apps/ci/cli/src/bin.ts");
			git("add", ".");
			git("commit", "-qm", "move files");
			const tip = sha("HEAD");
			git("switch", "-q", "layer");
			git("merge", "-q", "--no-ff", "--no-edit", "layout");
			git("switch", "-qc", "child");
			if (registered) git("rm", "-q", manifest);
			else write(manifest, "{}");
			git("add", ".");
			git("commit", "-qm", "change nested package registration");
			git("switch", "-q", "layer");
			git("merge", "-q", "--no-ff", "--no-edit", "child");
			const result = checkPrScope(false, "main", cwd);
			if (registered) assert.ok(result?.includes(tip.slice(0, 12)));
			else assert.equal(result, undefined);
		});
	}

	for (const mixed of ["neither", "parent", "child"]) {
		it(`checks both sides when a parent advances before folding and ${mixed} layer is mixed`, () => {
			const { cwd, git, write } = fixture();
			write("packages/core/src/file.ts");
			git("commit", "-qam", "contract");
			git("switch", "-qc", "child");
			write("apps/site/src/file.ts");
			if (mixed === "child") write("apps/cli/src/file.ts");
			git("commit", "-qam", "consumer");
			git("switch", "-q", "layer");
			write("packages/core/src/file.ts", "updated");
			if (mixed === "parent") write("apps/cli/src/file.ts");
			git("commit", "-qam", "contract fix");
			git("merge", "-q", "--no-ff", "--no-edit", "child");
			const result = checkPrScope(false, "main", cwd);
			if (mixed === "neither") assert.equal(result, undefined);
			else assert.match(result ?? "", /span 2 workspace packages/u);
		});
	}

	it("accepts a stack folded top-down when each layer changes one package", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "contract");
		git("switch", "-qc", "upper");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "consumer");
		git("switch", "-q", "layer");
		write("packages/core/src/other.ts");
		git("add", ".");
		git("commit", "-qm", "contract fix");
		git("switch", "-q", "upper");
		git("merge", "-q", "--no-edit", "layer");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "upper");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
	});

	it("accepts a lower layer merged up into a layer that already holds a fold", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "contract");
		git("switch", "-qc", "middle");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "consumer");
		git("switch", "-qc", "top");
		write("apps/site/src/file.ts");
		git("commit", "-qam", "surface");
		git("switch", "-q", "middle");
		git("merge", "-q", "--no-ff", "--no-edit", "top");
		git("switch", "-q", "layer");
		write("packages/core/src/other.ts");
		git("add", ".");
		git("commit", "-qm", "contract fix");
		git("switch", "-q", "middle");
		git("merge", "-q", "--no-edit", "layer");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "middle");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
	});

	function restackedStack(ownPaths: readonly string[]) {
		const { cwd, git, write } = fixture();
		write(`${first}/src/file.ts`);
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "middle");
		write("packages/core/src/file.ts", "superseded");
		write("apps/site/src/file.ts", "superseded");
		git("commit", "-qam", "earlier shape of the stack");
		git("switch", "-q", "layer");
		write(`${first}/src/file.ts`, "again");
		git("commit", "-qam", "bottom again");
		git("switch", "-q", "middle");
		git("merge", "-q", "--no-ff", "--no-commit", "layer");
		git("restore", "--source=layer", "--staged", "--worktree", ".");
		for (const path of ownPaths) write(path, "own");
		git("commit", "-qam", "restack middle on bottom");
		for (const [branch, path] of [
			["contract", "packages/core/src/file.ts"],
			["surface", "apps/site/src/file.ts"],
		] as const) {
			git("switch", "-qc", branch);
			write(path, branch);
			git("commit", "-qam", branch);
		}
		for (const [lower, upper] of [
			["contract", "surface"],
			["middle", "contract"],
			["layer", "middle"],
		] as const) {
			git("switch", "-q", lower);
			git("merge", "-q", "--no-ff", "--no-edit", upper);
		}
		return checkPrScope(false, "main", cwd);
	}

	it("ignores work a layer dropped when it was restacked before the fold", () => {
		assert.equal(restackedStack(["apps/cli/src/file.ts"]), undefined);
	});

	it("still rejects a restacked layer that keeps two packages", () => {
		assert.match(
			restackedStack(["apps/cli/src/file.ts", `${second}/src/file.ts`]) ?? "",
			/Folded layer .* span 2 workspace packages/u,
		);
	});

	it("accepts a staged fold merge of a one-package layer", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "upper");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "upper");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-commit", "upper");
		assert.equal(checkPrScope(true, "main", cwd), undefined);
	});

	it("rejects a staged fold merge of a layer that changes two packages", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "upper");
		write("apps/cli/src/file.ts");
		write("apps/site/src/file.ts");
		git("commit", "-qam", "upper");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-commit", "upper");
		assert.match(
			checkPrScope(true, "main", cwd) ?? "",
			/Folded layer .* 2 workspace packages/u,
		);
	});

	it("counts a staged fold merge's own resolution against the lower layer", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "upper");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "upper");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-commit", "upper");
		write("apps/site/src/file.ts");
		git("add", ".");
		assert.match(
			checkPrScope(true, "main", cwd) ?? "",
			/Folded layer .* 2 workspace packages/u,
		);
	});

	it("accepts three layers that stack:land merges top down with merge commits", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "middle");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "middle");
		git("switch", "-qc", "top");
		write("apps/site/src/file.ts");
		git("commit", "-qam", "top");
		git("switch", "-q", "middle");
		git("merge", "-q", "--no-ff", "--no-edit", "top");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "middle");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
	});

	it("still rejects the same stack when its layers were squashed into the bottom", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "middle");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "middle");
		git("switch", "-q", "layer");
		git("merge", "-q", "--squash", "middle");
		git("commit", "-qm", "squash");
		assert.match(
			checkPrScope(false, "main", cwd) ?? "",
			/changes span 2 workspace packages/u,
		);
	});

	it("treats pull requests squash-merged into a stack branch as layers", () => {
		const { cwd, write } = fixture();
		const squash = (subject: string) =>
			execFileSync("git", ["commit", "-qam", subject], {
				cwd,
				env: { ...env, GIT_COMMITTER_EMAIL: "noreply@github.com" },
			});
		write("packages/core/src/file.ts");
		squash("test(core): contract (#1)");
		write("apps/cli/src/file.ts");
		squash("test(cli): consumer (#2)");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
		write("apps/site/src/file.ts");
		write("apps/cli/src/file.ts", "again");
		squash("test(site): mixed (#3)");
		assert.match(
			checkPrScope(false, "main", cwd) ?? "",
			/Folded layer .* 2 workspace packages/u,
		);
	});

	it("still counts a pull request's own commits together", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "test(core): contract (#1)");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "test(cli): consumer (#2)");
		assert.match(
			checkPrScope(false, "main", cwd) ?? "",
			/PR changes span 2 workspace packages/u,
		);
	});

	it("counts only what a merge changes beyond git's automatic merge", () => {
		const { cwd, git, write } = fixture();
		const files = [`${first}/src/file.ts`, `${second}/src/file.ts`];
		const lines = (top: string, bottom: string) =>
			`${top}\nb\nc\nd\n${bottom}\n`;
		git("switch", "-q", "main");
		for (const file of files) write(file, lines("a", "e"));
		git("commit", "-qam", "lines");
		git("switch", "-q", "layer");
		git("merge", "-q", "main");
		for (const file of files) write(file, lines("A", "e"));
		git("commit", "-qam", "layer edits");
		git("switch", "-q", "main");
		for (const file of files) write(file, lines("a", "E"));
		git("commit", "-qam", "main edits");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-commit", "main");
		assert.equal(checkPrScope(true, undefined, cwd), undefined);
		for (const file of files) write(file, lines("A", "X"));
		git("add", ".");
		assert.match(
			checkPrScope(true, undefined, cwd) ?? "",
			/Staged changes span 2 workspace packages/u,
		);
	});

	it("splits layers folded into the bottom pull request in one merge", () => {
		const { cwd, git, write } = fixture();
		write(`${first}/src/file.ts`);
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "middle");
		write(`${second}/src/file.ts`);
		git("commit", "-qam", "middle");
		git("switch", "-qc", "top");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "top");
		git("switch", "-q", "layer");
		write(`${first}/src/file.ts`, "again");
		git("commit", "-qam", "bottom again");
		git("switch", "-q", "middle");
		git("merge", "-q", "--no-ff", "--no-edit", "layer");
		git("switch", "-q", "top");
		git("merge", "-q", "--no-ff", "--no-edit", "middle");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "top");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
	});

	it("checks the bottom layer of a fold the same way under CI's merge into main", () => {
		const { cwd, git, write } = fixture();
		write(`${first}/src/file.ts`);
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "upper");
		write(`${second}/src/file.ts`);
		git("commit", "-qam", "upper");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "upper");
		git("switch", "-qc", "side", "main");
		write(`${first}/src/side.ts`);
		git("add", ".");
		git("commit", "-qm", "side");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "side");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
		git("switch", "-q", "--detach", "main");
		git("merge", "-q", "--no-ff", "--no-edit", "layer");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
	});

	it("still rejects a two-package layer folded in one merge", () => {
		const { cwd, git, write } = fixture();
		write(`${first}/src/file.ts`);
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "middle");
		write(`${second}/src/file.ts`);
		write("apps/site/src/file.ts");
		git("commit", "-qam", "middle");
		git("switch", "-qc", "top");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "top");
		git("switch", "-q", "layer");
		write(`${first}/src/file.ts`, "again");
		git("commit", "-qam", "bottom again");
		git("switch", "-q", "middle");
		git("merge", "-q", "--no-ff", "--no-edit", "layer");
		git("switch", "-q", "top");
		git("merge", "-q", "--no-ff", "--no-edit", "middle");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "top");
		assert.match(
			checkPrScope(false, "main", cwd) ?? "",
			/Folded layer .* 2 workspace packages/u,
		);
	});

	it("checks a base merge's resolution of files both sides changed on its own", () => {
		const { cwd, git, write } = fixture();
		write(`${first}/src/file.ts`, "bottom");
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "upper");
		write(`${second}/src/file.ts`, "upper");
		git("commit", "-qam", "upper");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "upper");
		git("switch", "-q", "main");
		write(`${second}/src/file.ts`, "trunk");
		git("commit", "-qam", "trunk");
		git("switch", "-q", "layer");
		spawnSync("git", ["merge", "-q", "--no-commit", "main"], { cwd, env });
		write(`${second}/src/file.ts`, "upper and trunk");
		git("add", ".");
		assert.equal(checkPrScope(true, "main", cwd), undefined);
		write(`${first}/src/file.ts`, "bottom again");
		write("apps/cli/src/file.ts", "slipped in");
		git("add", ".");
		assert.match(
			checkPrScope(true, "main", cwd) ?? "",
			/changes span 2 workspace packages/u,
		);
	});

	it("checks the conflicts of a base merge one package at a time", () => {
		const { cwd, git, write } = fixture();
		const files = [`${first}/src/file.ts`, `${second}/src/file.ts`];
		write(files[0] ?? "", "bottom");
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "upper");
		write(files[1] ?? "", "upper");
		git("commit", "-qam", "upper");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "upper");
		git("switch", "-q", "main");
		for (const file of files) write(file, "trunk");
		git("commit", "-qam", "trunk");
		git("switch", "-q", "layer");
		spawnSync("git", ["merge", "-q", "--no-commit", "main"], { cwd, env });
		for (const file of files) write(file, "layer and trunk");
		write(`${first}/src/caller.ts`, "follows the merged contract");
		git("add", ".");
		assert.equal(checkPrScope(true, undefined, cwd), undefined);
		assert.equal(checkPrScope(true, "main", cwd), undefined);
		git("commit", "-qm", "merge main");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
		git("switch", "-q", "--detach", "main");
		git("merge", "-q", "--no-ff", "--no-edit", "layer");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
		git("switch", "-q", "layer");
		git("reset", "-q", "--hard", "HEAD~1");
		spawnSync("git", ["merge", "-q", "--no-commit", "main"], { cwd, env });
		for (const file of files) write(file, "layer and trunk");
		write("apps/cli/src/file.ts", "slipped in");
		write("apps/site/src/file.ts", "slipped in");
		git("add", ".");
		assert.match(
			checkPrScope(true, undefined, cwd) ?? "",
			/Staged changes span 2 workspace packages/u,
		);
	});

	it("rejects a folded layer that changes two packages", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "contract");
		git("switch", "-qc", "upper");
		write("apps/cli/src/file.ts");
		write("apps/site/src/file.ts");
		git("commit", "-qam", "consumers");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "upper");
		assert.match(
			checkPrScope(false, "main", cwd) ?? "",
			/Folded layer .* 2 workspace packages/u,
		);
	});

	it("counts changes made inside a fold merge against the lower layer", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "contract");
		git("switch", "-qc", "upper");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "consumer");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-commit", "upper");
		write("apps/site/src/file.ts");
		git("add", ".");
		git("commit", "-qm", "fold");
		assert.match(
			checkPrScope(false, "main", cwd) ?? "",
			/Folded layer .* 2 workspace packages/u,
		);
	});

	it("blocks deletions before the staged check can exit for an empty scope", () => {
		const { git, check } = fixture();
		git("rm", "-q", `${first}/src/file.ts`, `${second}/src/file.ts`);
		const result = check("", {}, "--staged", "--base=main");
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.match(result.stderr, /lint:pr-scope/u);
		assert.ok(result.stderr.includes(first) && result.stderr.includes(second));
		assert.match(result.stderr, /gh stack/u);
	});

	it("checks a PR but permits unrelated PRs in the same merge group", () => {
		const { git, check } = fixture();
		git("rm", "-q", "apps/site/src/file.ts", "apps/cli/src/file.ts");
		git("commit", "-qm", "remove");
		const args = ["--base=main", "--promotion", "--external-workspace-tests"];
		const pr = check("pull_request", {}, ...args);
		assert.equal(pr.status, 1, pr.stdout + pr.stderr);
		assert.match(pr.stderr, /lint:pr-scope/u);
		assert.equal(check("merge_group", {}, ...args).status, 0);
	});
});
