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
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
	);
	const git = (...args: string[]): string =>
		execFileSync(
			"git",
			["-c", "user.name=lane", "-c", "user.email=lane@localhost", ...args],
			{ cwd: dir, encoding: "utf8", env },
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
	const check = (group: string, head: string, eventBase = base) => {
		git("checkout", "--quiet", "--detach", group);
		return checkCheckout({
			cwd: dir,
			ref: `refs/heads/gh-readonly-queue/main/pr-5792-${base}`,
			base: eventBase,
			readHead: async (pull) => (pull === 5792 ? head : undefined),
		});
	};

	before(() => {
		dir = mkdtempSync(join(tmpdir(), "hobo-merge-group-head-"));
		git("init", "--quiet", "--initial-branch=main");
		commitFile(
			"pnpm-workspace.yaml",
			'packages:\n  - "packages/internal/providers/secrets/*"\n  - "apps/*"\n',
			"workspace",
		);
		commitFile("apps/cli/package.json", "{}\n", "cli manifest");
		commitFile("apps/site/package.json", "{}\n", "site manifest");
		const root = commitFile(
			"packages/internal/providers/secrets/bitwarden/package.json",
			"{}\n",
			"root",
		);
		commitFile("main.txt", "main\n", "main moves");
		base = git("rev-parse", "HEAD");
		git("update-ref", "refs/remotes/origin/main", base);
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

	it("passes a preceding entry in the same package in both squash and two-parent groups, reporting the overlap", async () => {
		git("checkout", "--quiet", "--detach", base);
		const preceding = commitFile(
			"packages/internal/providers/secrets/bitwarden/src/change.ts",
			"earlier\n",
			"previous entry",
		);
		const tree = git("merge-tree", "--write-tree", preceding, current);
		for (const parents of [[], ["-p", current]]) {
			const group = git(
				"commit-tree",
				tree,
				"-p",
				preceding,
				...parents,
				"-m",
				"group",
			);
			const result = await check(group, current, preceding);
			assert.equal(result.ok, true);
			assert.ok(result.ok);
			assert.equal(result.tree, tree);
			assert.match((result.overlap ?? []).join(". "), /bitwarden/u);
		}
		const refreshed = git(
			"commit-tree",
			tree,
			"-p",
			current,
			"-p",
			preceding,
			"-m",
			"refresh",
		);
		const group = git(
			"commit-tree",
			tree,
			"-p",
			preceding,
			"-p",
			refreshed,
			"-m",
			"group",
		);
		assert.deepEqual(await check(group, refreshed, preceding), {
			ok: true,
			tree,
		});
	});
	it("ignores an identical squashed lower layer and reports new changes to its package as an overlap", async () => {
		git("checkout", "--quiet", "--detach", base);
		const lower = commitFile("apps/cli/a.ts", "cli\n", "lower");
		const upper = commitFile("apps/site/b.ts", "site\n", "upper");
		const samePackage = commitFile(
			"apps/cli/c.ts",
			"another CLI file\n",
			"also changes CLI",
		);
		const squashed = squashGroup(lower);
		const merge = (head: string) =>
			git(
				"commit-tree",
				git("merge-tree", "--write-tree", squashed, head),
				"-p",
				squashed,
				"-m",
				"group",
			);
		assert.notEqual(squashed, lower);
		assert.equal((await check(merge(lower), lower, squashed)).ok, true);
		assert.equal((await check(merge(upper), upper, squashed)).ok, true);
		const overlap = await check(merge(samePackage), samePackage, squashed);
		assert.ok(overlap.ok);
		assert.match((overlap.overlap ?? []).join(". "), /apps\/cli/u);
		for (const head of [lower, upper]) {
			const result = await check(merge(head), head, squashed);
			assert.ok(result.ok);
			assert.equal(result.overlap, undefined);
		}
		const wrong = git(
			"commit-tree",
			git("rev-parse", `${squashed}^{tree}`),
			"-p",
			squashed,
			"-p",
			upper,
			"-m",
			"wrong",
		);
		await assert.rejects(
			check(wrong, lower, squashed),
			/parents do not match/u,
		);
	});
	it("refuses mismatched or unexpected parents even with an identical tree", async () => {
		const tree = git("merge-tree", "--write-tree", base, current);
		for (const args of [
			["-p", stale],
			["-p", base, "-p", stale],
			["-p", base, "-p", current, "-p", stale],
		]) {
			const group = git("commit-tree", tree, ...args, "-m", "wrong parents");
			await assert.rejects(check(group, current), /parents do not match/u);
		}
	});
	it("refuses a group built before main advanced", async () => {
		const group = squashGroup(current);
		git("update-ref", "refs/remotes/origin/main", group);
		try {
			await assert.rejects(check(group, current), /is-ancestor/u);
		} finally {
			git("update-ref", "refs/remotes/origin/main", base);
		}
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
		const overlapEnv =
			"${{ github.job == 'validate-parts' && needs.validate.outputs.queue-overlap || steps.group-head.outputs.queue-overlap }}";
		for (const id of ["scope", "check"]) {
			const step = steps.find((entry) => entry?.id === id);
			assert.equal(
				asObject(step?.env)?.HOBO_CI_QUEUE_OVERLAP,
				overlapEnv,
				`${name} ${id}`,
			);
		}
	}
	assert.equal(
		asObject(asObject(jobs?.validate)?.outputs)?.["queue-overlap"],
		"${{ steps.group-head.outputs.queue-overlap }}",
	);
});
