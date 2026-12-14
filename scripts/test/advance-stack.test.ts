import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { advanceStack } from "../dev/advance-stack.mts";

it("advances exactly the reviewed layer and rechecks its head before publication", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "stack-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			env: { PATH: process.env.PATH, HOME: cwd },
			stdio: "pipe",
		});
	git("init", "-b", "main");
	git("config", "user.name", "Local");
	git("config", "user.email", "local@example.com");
	git("remote", "add", "origin", "https://github.com/Hobo-Labs/HoBo.git");
	function commit(path: string, content = path) {
		writeFileSync(join(cwd, path), content);
		git("add", path);
		git("commit", "-m", path);
		return git("rev-parse", "HEAD").trim();
	}
	commit("root");
	git("switch", "-c", "parent");
	const parent = commit("first");
	git("switch", "-c", "child");
	const child = commit("second");
	git("switch", "main");
	git("merge", "--squash", "parent");
	git("commit", "-m", "squashed");
	const squash = git("rev-parse", "HEAD").trim();
	const other = commit("independent");
	git("update-ref", "refs/remotes/origin/main", other);
	git("switch", "child");
	const publication: string[] = [];
	let changed = false;
	let draft = false;
	let merged = squash;
	const run = (command: string, ...args: string[]) => {
		if (command === "git") {
			if (args[0] === "fetch") return "";
			if (args[0] !== "push") return git(...args);
		}
		if (command === "gh" && args[1] === "view") {
			const base = args[2] === "1";
			return JSON.stringify({
				state: base ? "MERGED" : "OPEN",
				isCrossRepository: false,
				isDraft: draft,
				headRefName: base ? "parent" : "child",
				baseRefName: base ? "main" : "parent",
				headRefOid: base
					? parent
					: changed && publication.length
						? "f".repeat(40)
						: child,
				mergeCommit: base ? { oid: merged } : null,
			});
		}
		publication.push([command, ...args].join(" "));
		return "";
	};
	const apply = () => advanceStack(["1", "2", "--apply"], run);
	assert.match(advanceStack(["1", "2"], run), /second/u);
	assert.equal(git("rev-parse", "HEAD").trim(), child);
	assert.equal(publication.length, 0);
	draft = true;
	assert.throws(apply, /ready child/u);
	draft = false;
	merged = other;
	assert.throws(apply, /Squash tree/u);
	merged = squash;
	assert.match(apply(), /second/u);
	assert.equal(
		publication[0],
		`pnpm agent:check -- --promotion --base=${other}`,
	);
	assert.match(publication[1] ?? "", /^gh pr edit 2 .*--base main$/u);
	assert.equal(
		publication[2],
		`git push origin ${git("rev-parse", "HEAD").trim()}:refs/heads/child`,
	);
	git("switch", "-c", "stale", child);
	git("branch", "-M", "child");
	changed = true;
	publication.length = 0;
	assert.throws(apply, /Stack moved/u);
	assert.equal(publication.length, 1);
});
