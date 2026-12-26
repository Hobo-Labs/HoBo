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
import { asList, asObject, type JsonObject } from "../ci/attestation.mts";
import { type Lane, loadLanes, plan } from "../ci/ci-lanes.mts";
import {
	checkCheckout,
	type GateState,
	type GithubFetch,
	mergeGroupReads,
	UNREADABLE_BUDGET_MS,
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
		parentLayer?: string,
	) => {
		git("checkout", "--quiet", "--detach", group);
		return checkCheckout({
			cwd: dir,
			ref: `refs/heads/gh-readonly-queue/main/pr-5792-${base}`,
			base: eventBase,
			readHead: async (pull) =>
				pull === 5792 && head
					? { sha: head, ...(parentLayer && { parentLayer }) }
					: { why: "GitHub answered 502 at /pulls/5792" },
			readGate: async (sha) =>
				sha !== head || gate === "unreadable"
					? { state: "unreadable", why: "GitHub answered 403" }
					: { state: gate },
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
	const treeLanes = lanes.filter(({ verdict }) => verdict !== "outside");
	const queueOnlyLanes = lanes.filter(
		({ events }) =>
			events.includes("merge_group") && !events.includes("pull_request"),
	);
	const planned = (
		event: string,
		changed: readonly string[],
		from: readonly Lane[] = lanes,
	) =>
		plan({
			lanes: from,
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
				[...planned(event, changed(group))].sort(),
				[
					...planned("pull_request", changed(refreshed), treeLanes),
					...planned("merge_group", changed(refreshed), queueOnlyLanes),
				].sort(),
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
			[
				"unreadable",
				/\(GitHub answered 403\)\. GitHub did not give a complete/u,
			],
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

	describe("a stacked layer queued on top of its parent layer", () => {
		const groupOn = (from: string, tree: string) =>
			git("commit-tree", tree, "-p", from, "-m", "group");
		const layerOn = (from: string, parent: string, head: string) =>
			groupOn(
				from,
				git("merge-tree", "--write-tree", `--merge-base=${parent}`, from, head),
			);
		const checkLayer = (
			group: string,
			head: string,
			from: string,
			parent?: string,
		) => check(group, head, from, "success", parent);
		let fork = "";
		let parent = "";
		let older = "";
		let layer = "";
		let landed = "";

		before(() => {
			git("checkout", "--quiet", "--detach", base);
			fork = commitFile("apps/cli/actor.ts", "one\n", "actor");
			parent = commitFile("apps/cli/actor.ts", "two\n", "parent layer");
			older = commitFile("apps/site/view.ts", "draft\n", "older layer head");
			layer = commitFile("apps/cli/actor.ts", "three\n", "layer");
			landed = groupOn(fork, git("merge-tree", "--write-tree", fork, parent));
		});

		it("passes the group GitHub builds from the layer's own diff and refreshes it", async () => {
			const group = layerOn(landed, parent, layer);
			const checked = await checkLayer(group, layer, landed, parent);
			assert.ok(checked.ok);
			assert.equal(checked.tree, git("rev-parse", `${group}^{tree}`));
			assert.match(
				checked.overlap.join("\n"),
				/own diff on top of its parent/u,
			);
		});

		it("tells the author to merge main, not to queue again, once no parent layer explains the group", async () => {
			const refused = await checkLayer(
				layerOn(landed, parent, layer),
				layer,
				landed,
			);
			assert.ok(!refused.ok);
			assert.match(refused.message, /conflicts with the base/u);
			assert.match(refused.message, /Merge origin\/main into the branch/u);
			assert.doesNotMatch(refused.message, /so GitHub rebuilds/u);
		});

		it("refuses a group whose base lacks the parent, never had it or reverted it", async () => {
			const reverted = groupOn(landed, git("rev-parse", `${fork}^{tree}`));
			for (const from of [fork, reverted]) {
				const group = layerOn(from, parent, older);
				assert.equal(
					git("show", `${group}:apps/cli/actor.ts`),
					"one",
					"the group drops the parent's change",
				);
				assert.equal((await checkLayer(group, older, from, parent)).ok, false);
			}
		});

		it("refuses a parent the head does not contain, an older head and an altered tree", async () => {
			const group = layerOn(landed, parent, layer);
			const lookalike = git(
				"commit-tree",
				git("rev-parse", `${parent}^{tree}`),
				"-p",
				fork,
				"-m",
				"same files, other commit",
			);
			git("checkout", "--quiet", "--detach", group);
			const altered = groupOn(
				landed,
				git(
					"rev-parse",
					`${commitFile("apps/site/extra.ts", "unreviewed\n", "extra")}^{tree}`,
				),
			);
			for (const [candidate, named] of [
				[group, lookalike],
				[layerOn(landed, parent, older), parent],
				[altered, parent],
			] as const)
				assert.equal(
					(await checkLayer(candidate, layer, landed, named)).ok,
					false,
				);
		});
	});

	it("fails when the current head cannot be read", async () => {
		await assert.rejects(
			check(squashGroup(current), ""),
			/current head of PR #5792 could not be read: GitHub answered 502/u,
		);
	});
});

type Answer = Readonly<{
	status?: number;
	headers?: Readonly<Record<string, string>>;
	body?: object;
}>;

const START = Date.parse("2026-12-24T01:34:42Z");
const HEAD = "f5dd19bfe2af88b5f782554d4e8ea45dfe44cfad";

function github(
	answer: (path: string, elapsedMs: number, call: number) => Answer,
	random = 0,
) {
	let now = START;
	const calls: string[] = [];
	const pauses: number[] = [];
	const lines: string[] = [];
	const fetch: GithubFetch = async (url, init) => {
		assert.equal(
			new Headers(init.headers).get("authorization"),
			"Bearer job-token",
		);
		const path = url.replace("https://api.github.test/repos/o/r", "");
		calls.push(path);
		const {
			status = 200,
			headers = {},
			body = {},
		} = answer(path, now - START, calls.length);
		return new Response(JSON.stringify(body), { status, headers });
	};
	const reads = mergeGroupReads({
		apiUrl: "https://api.github.test",
		repository: "o/r",
		token: "job-token",
		fetch,
		log: (line) => lines.push(line),
		clock: {
			now: () => now,
			pause: async (milliseconds) => {
				pauses.push(milliseconds);
				now += milliseconds;
			},
			random: () => random,
		},
	});
	return { ...reads, calls, pauses, lines, elapsed: () => now - START };
}

const pullBody = { number: 5792, head: { sha: HEAD }, base: {} };

it("reads the head SHA from the pull request with the job token, retrying failed reads", async () => {
	const api = github((_path, _elapsed, call) =>
		call === 1 ? { status: 502 } : { body: pullBody },
	);
	assert.deepEqual(await api.readHead(5792), { sha: HEAD });
	assert.deepEqual(api.calls, ["/pulls/5792", "/pulls/5792"]);
	assert.deepEqual(api.pauses, [3_000]);
});

it("names a parent layer only while the pull request targets a branch other than main", async () => {
	const parentLayer = "86013fa91cb5b3fd6a3e90480b688a1fb5ffef97";
	const readHead = (ref: string) =>
		github(() => ({
			body: { ...pullBody, base: { ref, sha: parentLayer } },
		})).readHead(5792);
	assert.deepEqual(await readHead("layer-below"), { sha: HEAD, parentLayer });
	assert.deepEqual(await readHead("main"), { sha: HEAD });
});

describe("required gate on the current head", () => {
	const other = "5740a32158af88b5f782554d4e8ea45dfe44cfad";
	const run = (id: number, serial: number, sha = HEAD) => ({
		id,
		run_number: serial,
		head_sha: sha,
	});
	const gate = (
		conclusion: string | null,
		status = "completed",
		sha = HEAD,
	) => [{ name: "PR impact gate", status, conclusion, head_sha: sha }];
	const runs = (...rows: JsonObject[]) => ({
		total_count: rows.length,
		workflow_runs: rows,
	});
	const actions =
		(
			listing: JsonObject,
			jobs: Readonly<Record<number, readonly JsonObject[]>> = {},
		) =>
		(path: string): Answer => {
			const id = /runs\/(\d+)\/jobs/u.exec(path)?.[1];
			const rows = jobs[Number(id)] ?? [];
			return {
				body: id ? { total_count: rows.length, jobs: rows } : listing,
			};
		};
	const read = async (
		listing: JsonObject,
		jobs: Readonly<Record<number, readonly JsonObject[]>> = {},
	) => {
		const api = github(actions(listing, jobs));
		return { ...(await api.readGate(HEAD)), api };
	};
	const passing = actions(runs(run(7, 1)), { 7: gate("success") });

	it("passes on a successful gate for the exact head at once", async () => {
		const { state, api } = await read(runs(run(7, 1)), { 7: gate("success") });
		assert.equal(state, "success");
		assert.deepEqual(api.pauses, []);
		assert.deepEqual(api.calls, [
			`/actions/workflows/hobo-ci.yml/runs?head_sha=${HEAD}&event=pull_request&per_page=100`,
			"/actions/runs/7/jobs?filter=latest&per_page=100",
		]);
	});
	it("fails fast on a missing run, a pending gate and a gate that did not succeed", async () => {
		for (const [state, listing, jobs] of [
			["missing", runs(), {}],
			["pending", runs(run(7, 1)), {}],
			["pending", runs(run(7, 1)), { 7: gate(null, "queued") }],
		] as const) {
			const answer = await read(listing, jobs);
			assert.equal(answer.state, state);
			assert.deepEqual(answer.api.pauses, [3_000, 3_000]);
		}
		for (const conclusion of ["failure", "cancelled", "skipped", "neutral"]) {
			const answer = await read(runs(run(7, 1)), { 7: gate(conclusion) });
			assert.equal(answer.state, "failed");
			assert.deepEqual(answer.api.pauses, []);
		}
	});
	it("takes the newest run, whatever an older one said", async () => {
		const jobs = { 7: gate("success"), 9: gate("failure") };
		assert.equal(
			(await read(runs(run(7, 1), run(9, 2)), jobs)).state,
			"failed",
		);
		assert.equal(
			(await read(runs(run(9, 1), run(7, 2)), jobs)).state,
			"success",
		);
	});
	it("never accepts another commit's gate or a partial listing, and says which it was", async () => {
		for (const [listing, jobs, why] of [
			[runs(run(7, 1, other)), { 7: gate("success") }, /another commit/u],
			[
				runs(run(7, 1)),
				{ 7: gate("success", "completed", other) },
				/gate job of another commit/u,
			],
			[
				runs(run(7, 1)),
				{ 7: [...gate("success"), ...gate("success")] },
				/2 gate jobs/u,
			],
			[
				{ ...runs(run(7, 1)), total_count: 2 },
				{ 7: gate("success") },
				/listed 1 of 2 runs, rate limit remaining not given/u,
			],
			[{}, {}, /listed no runs/u],
		] as const) {
			const answer = await read(listing, jobs);
			assert.ok(answer.state === "unreadable");
			assert.match(answer.why, why);
			assert.equal(answer.api.elapsed(), UNREADABLE_BUDGET_MS);
		}
	});
	it("outlasts a rate limit of six minutes and still needs a confirmed success", async () => {
		const limited: Answer = {
			status: 403,
			body: { message: "You have exceeded a secondary rate limit." },
		};
		for (const [conclusion, state] of [
			["success", "success"],
			["failure", "failed"],
		] as const) {
			const later = actions(runs(run(7, 1)), { 7: gate(conclusion) });
			const api = github((path, elapsed) =>
				elapsed < 6 * 60_000 ? limited : later(path),
			);
			assert.equal((await api.readGate(HEAD)).state, state);
			assert.deepEqual(api.pauses, [60_000, 120_000, 120_000, 120_000]);
			assert.match(
				api.lines[0] ?? "",
				/answered 403 "You have exceeded a secondary rate limit\." at \/actions\/workflows\/hobo-ci\.yml\/runs/u,
			);
		}
	});
	it("waits as long as Retry-After or the rate-limit reset asks", async () => {
		for (const headers of [
			{ "retry-after": "200" },
			{ "retry-after": new Date(START + 200_000).toUTCString() },
			{
				"x-ratelimit-limit": "15000",
				"x-ratelimit-remaining": "0",
				"x-ratelimit-reset": String((START + 200_000) / 1000),
			},
		]) {
			const api = github((path, elapsed) =>
				elapsed < 200_000 ? { status: 403, headers } : passing(path),
			);
			assert.equal((await api.readGate(HEAD)).state, "success");
			assert.deepEqual(api.pauses, [200_000]);
		}
	});
	it("stops at once, naming the reset, when the rate limit outlasts the budget", async () => {
		const api = github(() => ({
			status: 403,
			headers: {
				"x-ratelimit-limit": "15000",
				"x-ratelimit-remaining": "0",
				"x-ratelimit-reset": String(START / 1000 + 1800),
			},
		}));
		assert.deepEqual(await api.readGate(HEAD), {
			state: "unreadable",
			why: "GitHub answered 403 at /actions/workflows/hobo-ci.yml/runs, rate limit remaining 0 of 15000, resets 2026-12-24T02:04:42.000Z, after 1 reads",
		});
		assert.deepEqual(api.pauses, []);
	});
	it("reads once more at the end of the budget, whatever the jitter", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.double({ min: 0, max: 1, noNaN: true }),
				fc.constantFrom<Answer>(
					{ status: 403 },
					{ status: 429 },
					{ status: 502 },
					{
						status: 403,
						headers: { "x-ratelimit-remaining": "900" },
						body: { message: "You have exceeded a secondary rate limit." },
					},
				),
				async (random, bad) => {
					const api = github(
						(path, elapsed) =>
							elapsed < UNREADABLE_BUDGET_MS ? bad : passing(path),
						random,
					);
					assert.equal((await api.readGate(HEAD)).state, "success");
					assert.equal(api.elapsed(), UNREADABLE_BUDGET_MS);
				},
			),
		);
	});
	it("does not hold the queue for an answer that waiting cannot change", async () => {
		const refusals: readonly Answer[] = [
			...[401, 404, 422].map((status) => ({ status })),
			{
				status: 403,
				headers: { "x-ratelimit-remaining": "900" },
				body: { message: "Resource not accessible by integration" },
			},
			{ body: { ...runs(run(7, 1)), total_count: 101 } },
		];
		for (const refusal of refusals) {
			const api = github(() => refusal);
			assert.equal((await api.readGate(HEAD)).state, "unreadable");
			assert.deepEqual(api.pauses, [3_000, 3_000]);
		}
	});
	it("fails closed when reads never recover, sharing one budget with the head read", async () => {
		for (const random of [0, 0.5, 1]) {
			const api = github(
				(path, elapsed) =>
					path === "/pulls/5792" && elapsed > 100_000
						? { body: pullBody }
						: { status: 502 },
				random,
			);
			assert.deepEqual(await api.readHead(5792), { sha: HEAD });
			assert.equal((await api.readGate(HEAD)).state, "unreadable");
			assert.equal(api.elapsed(), UNREADABLE_BUDGET_MS);
		}
		const thrown = await mergeGroupReads({
			apiUrl: "https://api.github.test",
			repository: "o/r",
			token: "job-token",
			fetch: async () => {
				throw new TypeError("fetch failed");
			},
			log: () => undefined,
			clock: {
				now: (() => {
					let now = START;
					return () => (now += UNREADABLE_BUDGET_MS);
				})(),
				pause: async () => undefined,
				random: () => 0,
			},
		}).readGate(HEAD);
		assert.deepEqual(thrown, {
			state: "unreadable",
			why: "fetch failed, after 2 reads",
		});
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
			"timeout 9m node --no-warnings scripts/ci/merge-group-head.mts",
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
