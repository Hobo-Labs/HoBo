import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import fc from "fast-check";
import { asList, asObject } from "../ci/attestation.mts";
import { loadLanes, plan } from "../ci/ci-lanes.mts";
import {
	checkCheckout,
	currentHeadReader,
	type GateState,
	requiredGateReader,
} from "../ci/merge-group-head.mts";
import { planEvent } from "../ci/workflow.mts";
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
	const check = (
		group: string,
		head: string,
		eventBase = base,
		gate: GateState = "success",
	) => {
		git("checkout", "--quiet", "--detach", group);
		return checkCheckout({
			cwd: dir,
			ref: `refs/heads/gh-readonly-queue/main/pr-5792-${base}`,
			base: eventBase,
			readHead: async (pull) => (pull === 5792 ? head : undefined),
			readGate: async (sha) => (sha === head ? gate : "unreadable"),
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
			overlap: [],
		});
	});

	it("names the second parent of a merge-commit group", async () => {
		const tree = git("merge-tree", "--write-tree", base, stale);
		const group = git("commit-tree", tree, "-p", base, "-p", stale, "-m", "g");
		const result = await check(group, current);
		assert.ok(!result.ok);
		assert.deepEqual(result.stale, [stale]);
	});

	it("includes a preceding entry in both squash and two-parent groups", async () => {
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
			assert.deepEqual(await check(group, current, preceding), {
				ok: true,
				tree,
				overlap: [
					"the base also changed packages/internal/providers/secrets/bitwarden",
				],
			});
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
			overlap: [],
		});
	});
	it("ignores an identical squashed lower layer but still catches new changes to its package", async () => {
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
		const overlapWith = async (head: string) => {
			const result = await check(merge(head), head, squashed);
			assert.ok(result.ok);
			return result.overlap;
		};
		assert.deepEqual(await overlapWith(lower), []);
		assert.deepEqual(await overlapWith(upper), []);
		assert.deepEqual(await overlapWith(samePackage), [
			"the base also changed apps/cli",
		]);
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

	const PACKAGE_DIRS = [
		"apps/cli",
		"apps/site",
		"packages/internal/providers/secrets/bitwarden",
	];
	const WIDE = "tsconfig.base.json";
	const lanes = loadLanes();
	const planned = (event: string, changed: readonly string[]) =>
		plan({
			lanes,
			event,
			changed,
			attestedJobs: [],
			scope: () => ({ needed: true, reason: "" }),
			targetSeconds: 180,
			maxBuckets: 16,
			cpus: 4,
		}).planned;
	const edits = fc.uniqueArray(
		fc.constantFrom(
			...PACKAGE_DIRS.flatMap((path) => [`${path}/a.ts`, `${path}/b.ts`]),
			WIDE,
			"docs/notes.md",
		),
		{ minLength: 1, maxLength: 4 },
	);
	const commitEdits = (
		from: string,
		side: string,
		paths: readonly string[],
	) => {
		git("checkout", "--quiet", "--detach", from);
		for (const path of paths) {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), `${side}\n`);
		}
		git("add", "--all");
		git("commit", "--quiet", "-m", side);
		return git("rev-parse", "HEAD");
	};
	const groupPlanMatchesRefresh = (
		seen: Record<"conflicts" | "overlaps" | "separate", number>,
		report = (overlap: readonly string[]) => overlap,
	) =>
		fc.asyncProperty(edits, edits, async (onBase, onPull) => {
			const advanced = commitEdits(base, "base", onBase);
			const head = commitEdits(base, "pull", onPull);
			let tree: string;
			try {
				tree = git("merge-tree", "--write-tree", advanced, head);
			} catch {
				seen.conflicts += 1;
				return;
			}
			const group = git("commit-tree", tree, "-p", advanced, "-m", "group");
			const result = await check(group, head, advanced);
			assert.ok(result.ok);
			assert.equal(result.tree, tree);
			const touched = [onBase, onPull].map((side) =>
				PACKAGE_DIRS.filter(
					(path) =>
						side.includes(WIDE) ||
						side.some((file) => file.startsWith(`${path}/`)),
				),
			);
			const overlaps = PACKAGE_DIRS.some((path) =>
				touched.every((side) => side.includes(path)),
			);
			const overlap = report(result.overlap);
			if (!overlaps) {
				assert.deepEqual(overlap, []);
				seen.separate += 1;
				return;
			}
			seen.overlaps += 1;
			const refreshed = git(
				"commit-tree",
				tree,
				"-p",
				head,
				"-p",
				advanced,
				"-m",
				"refresh",
			);
			const changed = (to: string) =>
				git("diff", "--name-only", advanced, to).split("\n");
			const event = planEvent("merge_group", String(overlap.length > 0));
			assert.deepEqual(
				planned(event, changed(group)),
				planned("pull_request", changed(refreshed)),
			);
		});

	it("gives an overlapping group the plan of the same pull request freshly merged onto the queue base", async () => {
		const seen = { conflicts: 0, overlaps: 0, separate: 0 };
		await fc.assert(groupPlanMatchesRefresh(seen), {
			numRuns: 60,
			seed: 1257,
		});
		assert.ok(
			Object.values(seen).every((count) => count > 0),
			JSON.stringify(seen),
		);
	});

	for (const [name, dropped] of [
		["a shared package", /also changed/u],
		["a workspace-wide input", /workspace-wide/u],
	] as const)
		it(`finds a check that drops ${name}`, async () => {
			const result = await fc.check(
				groupPlanMatchesRefresh(
					{ conflicts: 0, overlaps: 0, separate: 0 },
					(overlap) => overlap.filter((reason) => !dropped.test(reason)),
				),
				{ numRuns: 60, seed: 1257, endOnFailure: true },
			);
			assert.equal(result.failed, true);
		});

	it("plans nothing until the head check has said whether to refresh", () => {
		for (const missing of [undefined, "", "yes"])
			assert.throws(() => planEvent("merge_group", missing), /did not say/u);
		assert.equal(planEvent("merge_group", "false"), "merge_group");
		assert.equal(planEvent("pull_request", undefined), "pull_request");
	});

	it("refuses a group whose current head has no successful required gate and says what to do", async () => {
		const group = squashGroup(current);
		for (const [gate, advice] of [
			["missing", /merge origin\/main into its branch and push/u],
			["pending", /again once the gate passes/u],
			["failed", /Fix the failure/u],
			["unreadable", /complete answer/u],
		] as const)
			await assert.rejects(check(group, current, base, gate), (error) => {
				assert.ok(error instanceof Error);
				assert.ok(
					error.message.includes(`is ${gate} on its current head ${current}`),
				);
				assert.match(error.message, advice);
				return true;
			});
		assert.equal((await check(group, current)).ok, true);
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

describe("required gate on the current head", () => {
	const head = "f5dd19bfe2af88b5f782554d4e8ea45dfe44cfad";
	const other = "5740a32158af88b5f782554d4e8ea45dfe44cfad";
	const run = (id: number, serial: number, sha = head) => ({
		id,
		run_number: serial,
		head_sha: sha,
	});
	const gate = (
		conclusion: string | null,
		status = "completed",
		sha = head,
	) => [{ name: "PR impact gate", status, conclusion, head_sha: sha }];
	const runs = (...rows: object[]) => ({
		total_count: rows.length,
		workflow_runs: rows,
	});
	const read = async (
		listings: readonly (object | undefined)[],
		jobs: Readonly<Record<number, readonly object[]>> = {},
	) => {
		const calls: string[] = [];
		const pauses: number[] = [];
		let listed = 0;
		const state = await requiredGateReader({
			apiUrl: "https://api.github.test",
			repository: "o/r",
			token: "job-token",
			pause: async (milliseconds) => {
				pauses.push(milliseconds);
			},
			fetch: async (url) => {
				calls.push(url);
				const id = /runs\/(\d+)\/jobs/u.exec(url)?.[1];
				const rows = jobs[Number(id)] ?? [];
				const answer = id
					? { total_count: rows.length, jobs: rows }
					: listings[Math.min(listed++, listings.length - 1)];
				return answer === undefined
					? { ok: false, status: 502, json: async () => ({}) }
					: { ok: true, status: 200, json: async () => answer };
			},
		})(head);
		return { state, calls, pauses };
	};

	it("passes on a successful gate for the exact head at once", async () => {
		const { state, calls, pauses } = await read([runs(run(7, 1))], {
			7: gate("success"),
		});
		assert.equal(state, "success");
		assert.deepEqual(pauses, []);
		assert.deepEqual(calls, [
			`https://api.github.test/repos/o/r/actions/workflows/hobo-ci.yml/runs?head_sha=${head}&event=pull_request&per_page=100`,
			"https://api.github.test/repos/o/r/actions/runs/7/jobs?filter=latest&per_page=100",
		]);
	});
	it("reports a missing run, a pending gate and a gate that did not succeed", async () => {
		assert.equal((await read([runs()])).state, "missing");
		assert.equal((await read([runs(run(7, 1))])).state, "pending");
		assert.equal(
			(await read([runs(run(7, 1))], { 7: gate(null, "queued") })).state,
			"pending",
		);
		for (const conclusion of ["failure", "cancelled", "skipped", "neutral"])
			assert.equal(
				(await read([runs(run(7, 1))], { 7: gate(conclusion) })).state,
				"failed",
			);
	});
	it("takes the newest run, whatever an older one said", async () => {
		const jobs = { 7: gate("success"), 9: gate("failure") };
		assert.equal(
			(await read([runs(run(7, 1), run(9, 2))], jobs)).state,
			"failed",
		);
		assert.equal(
			(await read([runs(run(9, 1), run(7, 2))], jobs)).state,
			"success",
		);
	});
	it("never accepts another commit's gate or a partial listing", async () => {
		for (const [listing, jobs] of [
			[runs(run(7, 1, other)), { 7: gate("success") }],
			[runs(run(7, 1)), { 7: gate("success", "completed", other) }],
			[runs(run(7, 1)), { 7: [...gate("success"), ...gate("success")] }],
			[{ ...runs(run(7, 1)), total_count: 2 }, { 7: gate("success") }],
			[{}, {}],
		] as const)
			assert.equal((await read([listing], jobs)).state, "unreadable");
	});
	it("retries a failed read a bounded number of times and then fails closed", async () => {
		const jobs = { 7: gate("success") };
		const recovered = await read([undefined, runs(run(7, 1))], jobs);
		assert.equal(recovered.state, "success");
		assert.equal(recovered.pauses.length, 1);
		const down = await read([undefined], jobs);
		assert.equal(down.state, "unreadable");
		assert.equal(down.calls.length, 3);
		const thrown = await requiredGateReader({
			apiUrl: "https://api.github.test",
			repository: "o/r",
			token: "job-token",
			pause: async () => undefined,
			fetch: async () => {
				throw new TypeError("fetch failed");
			},
		})(head);
		assert.equal(thrown, "unreadable");
	});
});

it("runs before any tool setup or install in every validation job that can gate a merge group", () => {
	const jobs = asObject(
		workflowDocument(readFileSync(".github/workflows/hobo-ci.yml", "utf8"))
			.jobs,
	);
	for (const name of ["validate", "validate-direct", "validate-retry"]) {
		const job = asObject(jobs?.[name]);
		assert.equal(asObject(job?.permissions)?.["pull-requests"], "read");
		assert.equal(asObject(job?.permissions)?.actions, "read");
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

it("hands every planning step the refresh answer and skips checkpoint lookup for a refresh", () => {
	const jobs = asObject(
		workflowDocument(readFileSync(".github/workflows/hobo-ci.yml", "utf8"))
			.jobs,
	);
	const validate = asObject(jobs?.validate);
	assert.equal(
		asObject(validate?.outputs)?.["queue-refresh"],
		"${{ steps.group-head.outputs.refresh }}",
	);
	const steps = asList(validate?.steps)?.map(asObject) ?? [];
	assert.match(
		String(steps.find((step) => step?.id === "pr-tree")?.if),
		/&& steps\.group-head\.outputs\.refresh == 'false'$/u,
	);
	const planning = steps.filter((step) =>
		/workflow\.mts|pnpm-install\.mts|ci:verify/u.test(String(step?.run)),
	);
	assert.equal(planning.length, 5);
	for (const step of [
		...planning,
		steps.find((entry) => String(entry?.uses).endsWith("/deps-layer")),
	])
		assert.equal(
			asObject(step?.env)?.HOBO_CI_QUEUE_REFRESH,
			"${{ steps.group-head.outputs.refresh || needs.validate.outputs.queue-refresh }}",
			String(step?.name),
		);
});
