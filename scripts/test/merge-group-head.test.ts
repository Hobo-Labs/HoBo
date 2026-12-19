import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { asList, asObject } from "../ci/attestation.mts";
import { checkCheckout, currentHeadReader } from "../ci/merge-group-head.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

const PACT_WORLD =
	"packages/internal/providers/secrets/bitwarden/test/support/pact-world.ts";

describe("merge-group head check", () => {
	let dir = "";
	let base = "";
	let stale = "";
	let current = "";
	const git = (...args: string[]): string =>
		execFileSync(
			"git",
			["-c", "user.name=lane", "-c", "user.email=lane@localhost", ...args],
			{ cwd: dir, encoding: "utf8" },
		).trim();
	const commitFile = (path: string, text: string, message: string): string => {
		execFileSync("mkdir", ["-p", join(dir, path, "..")]);
		writeFileSync(join(dir, path), text);
		git("add", path);
		git("commit", "--quiet", "-m", message);
		return git("rev-parse", "HEAD");
	};
	const squashGroup = (prSide: string): string => {
		const tree = git("merge-tree", "--write-tree", base, prSide);
		return git("commit-tree", tree, "-p", base, "-m", "group");
	};
	const check = (group: string, head: string) => {
		git("checkout", "--quiet", "--detach", group);
		return checkCheckout({
			cwd: dir,
			ref: `refs/heads/gh-readonly-queue/main/pr-5792-${base}`,
			base,
			readHead: async (pull) => (pull === 5792 ? head : undefined),
		});
	};

	before(() => {
		dir = mkdtempSync(join(tmpdir(), "hobo-merge-group-head-"));
		git("init", "--quiet", "--initial-branch=main");
		const root = commitFile("README.md", "root\n", "root");
		commitFile("main.txt", "main\n", "main moves");
		base = git("rev-parse", "HEAD");
		git("checkout", "--quiet", "-b", "pr", root);
		stale = commitFile(PACT_WORLD, "filter by state\n", "stale head");
		current = commitFile(PACT_WORLD, "parse, then filter\n", "pushed head");
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	it("fails a squash group built from the pre-push head and names it", async () => {
		const result = await check(squashGroup(stale), current);
		assert.equal(result.ok, false);
		assert.ok(!result.ok);
		assert.deepEqual(result.stale, [stale]);
		assert.match(result.message, new RegExp(`current head ${current}`, "u"));
		assert.match(result.message, new RegExp(`commit: ${stale}\\.`, "u"));
	});

	it("passes a group built from the current head", async () => {
		const group = squashGroup(current);
		assert.deepEqual(await check(group, current), {
			ok: true,
			tree: git("rev-parse", `${group}^{tree}`),
		});
	});

	it("names the second parent of a merge-commit group", async () => {
		const tree = git("merge-tree", "--write-tree", base, stale);
		const group = git("commit-tree", tree, "-p", base, "-p", stale, "-m", "g");
		const result = await check(group, current);
		assert.ok(!result.ok);
		assert.deepEqual(result.stale, [stale]);
	});

	it("fails when the current head cannot be read", async () => {
		await assert.rejects(
			check(squashGroup(current), ""),
			/current head of PR #5792 could not be read/u,
		);
	});
});

it("reads the head SHA from the pull request with the job token, retrying failed reads", async () => {
	const head = "f5dd19bfe2af88b5f782554d4e8ea45dfe44cfad";
	const calls: string[] = [];
	const read = currentHeadReader({
		apiUrl: "https://api.github.test",
		repository: "o/r",
		token: "job-token",
		fetch: async (url, init) => {
			calls.push(
				`${url} ${new Headers(init.headers).get("authorization") ?? ""}`,
			);
			return calls.length === 1
				? { ok: false, status: 502, json: async () => ({}) }
				: {
						ok: true,
						status: 200,
						json: async () => ({ number: 5792, head: { sha: head }, base: {} }),
					};
		},
	});
	assert.equal(await read(5792), head);
	assert.deepEqual(calls, [
		"https://api.github.test/repos/o/r/pulls/5792 Bearer job-token",
		"https://api.github.test/repos/o/r/pulls/5792 Bearer job-token",
	]);
});

it("runs before any tool setup or install in every validation job that can gate a merge group", () => {
	const jobs = asObject(
		workflowDocument(readFileSync(".github/workflows/hobo-ci.yml", "utf8"))
			.jobs,
	);
	for (const name of ["validate", "validate-direct", "validate-retry"]) {
		const job = asObject(jobs?.[name]);
		assert.equal(asObject(job?.permissions)?.["pull-requests"], "read");
		const steps = asList(job?.steps)?.map(asObject) ?? [];
		const check = steps.findIndex((step) => step?.id === "group-head");
		assert.equal(
			steps[check]?.if,
			"github.event_name == 'merge_group' && github.job != 'validate-parts'",
		);
		assert.equal(
			steps[check]?.run,
			"timeout 90s node --no-warnings scripts/ci/merge-group-head.mts",
		);
		assert.equal(
			asObject(steps[check]?.env)?.GITHUB_TOKEN,
			"${{ github.token }}",
		);
		const firstSetup = steps.findIndex(
			(step) =>
				step?.id === "group-tree" ||
				step?.id === "pr-tree" ||
				String(step?.uses ?? "").startsWith("$/.github/actions/"),
		);
		assert.ok(check > 0 && check < firstSetup);
	}
});
