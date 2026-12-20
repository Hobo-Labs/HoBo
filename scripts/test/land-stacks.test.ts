import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
	allowedMethod,
	type Gh,
	github,
	land,
	landStacks,
	type MergeMethod,
	type Pull,
	parseArgs,
	plan,
	runCommand,
	stacks,
	unplanned,
} from "../dev/land-stacks.mts";

const pull = (number: number, base: string, draft = false): Pull => ({
	number,
	title: `layer ${number}`,
	branch: `layer-${number}`,
	base,
	head: `${number}`.padStart(40, "a"),
	draft,
});

const tipOf = (pulls: readonly Pull[], branch: string) =>
	pulls.find((candidate) => candidate.branch === branch)?.head ?? "";

const chain = (...numbers: number[]) =>
	numbers.map((number, index) =>
		pull(number, index === 0 ? "main" : `layer-${numbers[index - 1]}`),
	);

function fake(pulls: Pull[], method: MergeMethod, segments: number[] = []) {
	let open = [...pulls];
	const landed: Array<{
		number: number;
		head: string;
		method?: MergeMethod | undefined;
	}> = [];
	const gh: Gh = {
		pulls: () => open,
		mergeMethod: () => method,
		branchTip: (branch) => tipOf(open, branch),
		landStack(top, how) {
			landed.push({ number: top.number, head: top.head, method: how });
			if (top.base === "main") return { status: "enqueued", message: "queued" };
			return {
				status: "pending",
				message: "started",
				request: `r${top.number}`,
			};
		},
		settle(top) {
			const start = Math.max(
				...segments.filter((first) => first <= top.number),
			);
			const below = open.find((candidate) => candidate.number === start - 1);
			open = open
				.filter(
					(candidate) =>
						candidate.number < start || candidate.number > top.number,
				)
				.map((candidate) =>
					candidate === below
						? { ...candidate, head: `${top.number}`.padStart(40, "f") }
						: candidate,
				);
			return { status: "merged", message: "merged" };
		},
	};
	return { gh, landed };
}

describe("stack discovery", () => {
	it("follows each chain from its main-based bottom and stops at forks", () => {
		const pulls = [
			...chain(1, 2, 3),
			pull(4, "layer-3"),
			pull(5, "layer-3"),
			pull(6, "main"),
		];
		assert.deepEqual(
			stacks(pulls).map((stack) => [
				stack.bottom.number,
				stack.layers.map((layer) => layer.number),
			]),
			[
				[1, [2, 3]],
				[6, []],
			],
		);
	});

	it("lands only the ready layers below the first draft", () => {
		const [bottom, ...layers] = chain(1, 2, 3, 4);
		assert.ok(bottom);
		const drafted = layers.map((layer) =>
			layer.number === 3 ? { ...layer, draft: true } : layer,
		);
		const result = plan({ bottom, layers: drafted });
		assert.deepEqual(
			result.ready.map((layer) => layer.number),
			[2],
		);
		assert.deepEqual(
			result.held.map((layer) => layer.number),
			[3, 4],
		);
		assert.equal(plan({ bottom, layers }, 1).ready.length, 1);
		assert.deepEqual(
			plan({ bottom: { ...bottom, draft: true }, layers }).ready,
			[],
		);
	});
});

describe("layers outside every stack", () => {
	it("reports a layer whose base branch outlived its merged pull request and refuses to land it", () => {
		const { gh, landed } = fake(
			[pull(5326, "layer-5310"), ...chain(7, 8)],
			"squash",
		);
		const named = landStacks(gh, { apply: true, only: 5326 });
		assert.equal(named.refused, true);
		assert.match(
			named.report.join("\n"),
			/#5326 orphaned: its base layer-5310 is neither main nor an open pull request's branch/u,
		);
		assert.deepEqual(landed, []);
		const all = landStacks(gh, { apply: false });
		assert.equal(all.refused, false);
		assert.match(all.report.join("\n"), /#7\.\.#8 land as one unit/u);
		assert.match(all.report.join("\n"), /#5326 orphaned/u);
	});

	it("names the stranded layer below a layer it holds up, and the fork that holds a stack", () => {
		const reasons = unplanned([
			pull(2, "gone"),
			pull(3, "layer-2"),
			...chain(4, 5),
			pull(6, "layer-5"),
			pull(7, "layer-5"),
		]).map((entry) => [entry.pull.number, entry.reason.split(":")[0]]);
		assert.deepEqual(reasons, [
			[2, "orphaned"],
			[3, "orphaned"],
			[6, "held"],
			[7, "held"],
		]);
		assert.match(
			unplanned([pull(2, "gone"), pull(3, "layer-2")])[1]?.reason ?? "",
			/#2's base gone/u,
		);
	});

	it("holds a layer whose base is the branch of two open pull requests", () => {
		const twin = { ...pull(3, "elsewhere"), branch: "layer-2" };
		const reasons = unplanned([pull(2, "other"), twin, pull(4, "layer-2")]);
		const held = reasons.find((entry) => entry.pull.number === 4)?.reason ?? "";
		assert.match(
			held,
			/^held: 2 open pull requests have branch layer-2 \(#2, #3\)/u,
		);
	});

	it("places every open pull request in exactly one stack or reports it", () => {
		const forest = fc
			.array(fc.integer({ min: -2, max: 11 }), { minLength: 1, maxLength: 12 })
			.map((parents) =>
				parents.map((parent, index) =>
					pull(
						index + 1,
						parent === -1
							? "main"
							: parent === -2 || parent === index
								? "merged-elsewhere"
								: `layer-${parent + 1}`,
					),
				),
			);
		fc.assert(
			fc.property(forest, (pulls) => {
				const stacked = stacks(pulls).flatMap((stack) =>
					[stack.bottom, ...stack.layers].map((entry) => entry.number),
				);
				const reported = unplanned(pulls).map((entry) => entry.pull.number);
				const placed = [...stacked, ...reported].sort((a, b) => a - b);
				assert.deepEqual(
					placed,
					pulls.map((entry) => entry.number),
				);
			}),
		);
	});
});

describe("landing", () => {
	it("previews without landing anything", () => {
		const { gh, landed } = fake(chain(1, 2, 3), "merge");
		assert.match(
			land(gh, { apply: false }).join("\n"),
			/#1\.\.#3 land as one unit/u,
		);
		assert.deepEqual(landed, []);
	});

	it("asks GitHub to land each stack once, from its top ready layer at its reviewed head", () => {
		const { gh, landed } = fake([...chain(1, 2, 3), pull(9, "main")], "merge");
		land(gh, { apply: true });
		assert.deepEqual(landed, [
			{ number: 3, head: "3".padStart(40, "a"), method: "merge" },
			{ number: 9, head: "9".padStart(40, "a"), method: "merge" },
		]);
	});

	it("follows GitHub's native stack segments down to the queue", () => {
		const { gh, landed } = fake(chain(1, 2, 3, 4, 5), "squash", [2, 4]);
		const report = land(gh, { apply: true });
		assert.deepEqual(
			landed.map((entry) => [entry.number, entry.head.slice(-1)]),
			[
				[5, "5"],
				[3, "5"],
				[1, "3"],
			],
		);
		assert.match(report.join("\n"), /#1: enqueued/u);
	});

	it("skips a stack whose bottom is a draft and limits landing to a named stack", () => {
		const drafted = chain(1, 2).map((layer, index) =>
			index === 0 ? { ...layer, draft: true } : layer,
		);
		const { gh, landed } = fake([...drafted, ...chain(7, 8)], "squash");
		land(gh, { apply: true });
		assert.deepEqual(
			landed.map((entry) => entry.number),
			[8],
		);
		const named = fake([...chain(1, 2), ...chain(7, 8)], "squash");
		land(named.gh, { apply: true, only: 2 });
		assert.deepEqual(
			named.landed.map((entry) => entry.number),
			[2],
		);
	});
});

describe("queue entries carry the branch's current head", () => {
	const reported = "5740a32158ae3a16b29574e876eee2ade95a1990";
	const pushed = "f5dd19bfe2af88b5f782554d4e8ea45dfe44cfad";

	it("refuses to queue a pull request whose push GitHub has not shown yet", () => {
		const bottom = { ...pull(5792, "main"), head: reported };
		const calls: string[] = [];
		const gh: Gh = {
			pulls: () => [bottom],
			mergeMethod: () => "merge",
			branchTip: () => pushed,
			landStack(top) {
				calls.push(top.head);
				return { status: "enqueued", message: "queued" };
			},
			settle: () => ({ status: "failed", message: "unused" }),
		};
		const report = land(gh, { apply: true }).join("\n");
		assert.deepEqual(calls, []);
		assert.match(report, /#5792: refused: GitHub has not caught up/u);
		assert.match(
			report,
			/at f5dd19bfe2 on layer-5792, but GitHub reports 5740a32158/u,
		);
	});

	type World = Readonly<{
		pulls: Pull[];
		tips: ReadonlyMap<string, string>;
		method: MergeMethod;
		maxLayers: number | undefined;
	}>;

	const world: fc.Arbitrary<World> = fc
		.record({
			stacks: fc.array(
				fc.array(fc.record({ draft: fc.boolean(), moved: fc.boolean() }), {
					minLength: 1,
					maxLength: 5,
				}),
				{ minLength: 1, maxLength: 3 },
			),
			method: fc.constantFrom<MergeMethod>("merge", "squash"),
			maxLayers: fc.option(fc.integer({ min: 1, max: 5 }), {
				nil: undefined,
			}),
		})
		.map(({ stacks: layouts, method, maxLayers }) => {
			const pulls: Pull[] = [];
			const tips = new Map<string, string>();
			let number = 1;
			for (const layers of layouts) {
				let base = "main";
				for (const { draft, moved } of layers) {
					const layer = pull(number++, base, draft);
					pulls.push(layer);
					tips.set(
						layer.branch,
						moved ? `${layer.number}`.padStart(40, "e") : layer.head,
					);
					base = layer.branch;
				}
			}
			return { pulls, tips, method, maxLayers };
		});

	const landedLayers = (pulls: readonly Pull[], top: Pull) => {
		const byBranch = new Map(pulls.map((layer) => [layer.branch, layer]));
		const layers = [top];
		for (
			let below = byBranch.get(top.base);
			below;
			below = byBranch.get(below.base)
		)
			layers.push(below);
		return layers;
	};

	const queuesOnlyBranchTips = (
		branchTip: (current: World, branch: string) => string,
	) =>
		fc.property(world, (current) => {
			const landed: Pull[][] = [];
			const gh: Gh = {
				pulls: () => current.pulls,
				mergeMethod: () => current.method,
				branchTip: (branch) => branchTip(current, branch),
				landStack(top) {
					landed.push(landedLayers(current.pulls, top));
					return { status: "enqueued", message: "queued" };
				},
				settle: () => ({ status: "failed", message: "unused" }),
			};
			land(gh, { apply: true, maxLayers: current.maxLayers });
			for (const layers of landed)
				for (const layer of layers)
					assert.equal(current.tips.get(layer.branch), layer.head);
			const inSync = current.pulls.every(
				(layer) => current.tips.get(layer.branch) === layer.head,
			);
			if (inSync)
				assert.equal(
					landed.length,
					stacks(current.pulls).filter((stack) => !stack.bottom.draft).length,
				);
		});

	it("lands every layer at its branch tip and refuses the rest", () => {
		fc.assert(
			queuesOnlyBranchTips((current, branch) => current.tips.get(branch) ?? ""),
			{ numRuns: 300, seed: 5792 },
		);
	});

	it("fails the same property when the head comes only from GitHub's pull request record", () => {
		const outcome = fc.check(
			queuesOnlyBranchTips(
				(current, branch) =>
					current.pulls.find((layer) => layer.branch === branch)?.head ?? "",
			),
			{ numRuns: 300, seed: 5792 },
		);
		assert.equal(outcome.failed, true);
	});
});

describe("arguments", () => {
	it("accepts only known flags", () => {
		assert.deepEqual(parseArgs(["--pr=4", "--max=3", "--apply"]), {
			apply: true,
			only: 4,
			maxLayers: 3,
			repo: "Hobo-Labs/HoBo",
		});
		assert.throws(() => parseArgs(["--force"]));
	});

	it("ignores the separator pnpm passes through from `pnpm run stack:land -- …`", () => {
		assert.deepEqual(parseArgs(["--", "--pr=5", "--apply"]), {
			apply: true,
			only: 5,
			maxLayers: undefined,
			repo: "Hobo-Labs/HoBo",
		});
	});
});

describe("layer merge commits under a squash-only main", () => {
	const layered = (
		pulls: Pull[],
		allowsMergeCommits: boolean,
		refuse: number[] = [],
	) => {
		let open = [...pulls];
		const calls: string[] = [];
		const gh: Gh = {
			pulls: () => open,
			mergeMethod: () => "squash",
			allowsMergeCommits: () => allowsMergeCommits,
			branchTip: (branch) => tipOf(open, branch),
			mergeLayer(layer) {
				calls.push(`merge #${layer.number} at ${layer.head.slice(-2)}`);
				if (refuse.includes(layer.number))
					return { status: "failed", message: "Head branch was modified" };
				open = open
					.filter((candidate) => candidate !== layer)
					.map((candidate) =>
						candidate.branch === layer.base
							? { ...candidate, head: `${layer.number}`.padStart(40, "m") }
							: candidate,
					);
				return {
					status: "merged",
					message: "Pull Request successfully merged",
				};
			},
			landStack(top, how) {
				calls.push(
					`land #${top.number} ${how ?? "queue"} at ${top.head.slice(-2)}`,
				);
				return { status: "enqueued", message: "queued" };
			},
			settle: () => ({ status: "failed", message: "unused" }),
		};
		return { gh, calls };
	};

	it("merges each layer into the one below with a merge commit, top down, then queues only the bottom", () => {
		const { gh, calls } = layered(chain(1, 2, 3), true);
		const report = land(gh, { apply: true });
		assert.deepEqual(calls, [
			"merge #3 at a3",
			"merge #2 at m3",
			"land #1 squash at m2",
		]);
		assert.match(report.join("\n"), /#1: enqueued/u);
	});

	it("keeps GitHub's stacked merge when the repository forbids merge commits", () => {
		const { gh, calls } = layered(chain(1, 2, 3), false);
		land(gh, { apply: true });
		assert.deepEqual(calls, ["land #3 squash at a3"]);
	});

	it("stops before queueing when a layer merge is refused", () => {
		const { gh, calls } = layered(chain(1, 2, 3), true, [2]);
		const report = land(gh, { apply: true });
		assert.deepEqual(calls, ["merge #3 at a3", "merge #2 at m3"]);
		assert.match(report.join("\n"), /#2: failed Head branch was modified/u);
	});

	it("previews without merging any layer", () => {
		const { gh, calls } = layered(chain(1, 2, 3), true);
		land(gh, { apply: false });
		assert.deepEqual(calls, []);
	});
});

describe("GitHub refusals", () => {
	const scripted = (
		answers: Array<(top: Pull, how?: MergeMethod) => string>,
	) => {
		const calls: string[] = [];
		const gh: Gh = {
			pulls: () => chain(1, 2, 3, 4),
			mergeMethod: () => "squash",
			branchTip: (branch) => tipOf(chain(1, 2, 3, 4), branch),
			landStack(top, how) {
				calls.push(`#${top.number} ${how ?? "queue"}`);
				const answer = answers.shift()?.(top, how) ?? "enqueued";
				return answer === "enqueued"
					? { status: "enqueued", message: "queued" }
					: { status: "failed", message: answer };
			},
			settle: () => ({ status: "failed", message: "unused" }),
		};
		return { gh, calls };
	};

	it("lands the layers under one that is not a descendant of its parent", () => {
		const { gh, calls } = scripted([
			() =>
				"Stack needs to be rebased: PR #3's branch is not a linear descendant of PR #2's branch.",
		]);
		const report = land(gh, { apply: true });
		assert.deepEqual(calls, ["#4 squash", "#2 squash"]);
		assert.match(report.join("\n"), /#3 is not a descendant/u);
	});

	it("lets the merge queue choose the method for the segment that reaches main", () => {
		const { gh, calls } = scripted([
			() =>
				"Custom merge params are not supported when merging via a merge queue",
		]);
		land(gh, { apply: true });
		assert.deepEqual(calls, ["#4 squash", "#4 queue"]);
	});
});

describe("layer merges through git", () => {
	const recorded = (tips: Record<string, string>) => {
		const calls: string[][] = [];
		let fetched = "";
		const run = (command: string, ...args: string[]) => {
			calls.push([command, ...args]);
			if (args[0] === "fetch") fetched = String(args.at(-1));
			if (args[0] === "rev-parse") return `${tips[fetched] ?? ""}\n`;
			if (args[0] === "merge-tree") return "tree1\n";
			if (args[0] === "config")
				return args[1] === "user.name" ? "Claude\n" : "noreply@anthropic.com\n";
			if (args[0] === "commit-tree") return "merge1\n";
			if (command === "gh") return "true\n";
			return "";
		};
		return { gh: github(run, "o/r"), calls };
	};
	const layer = pull(2, "layer-1");

	it("pushes a signed merge commit of the reviewed head onto the layer below, without the REST merge GitHub refuses for stacked PRs", () => {
		const { gh, calls } = recorded({
			"refs/heads/layer-2": layer.head,
			"refs/heads/layer-1": "b".repeat(40),
		});
		assert.deepEqual(gh.mergeLayer?.(layer), {
			status: "merged",
			message: "pushed merge1",
		});
		assert.deepEqual(
			calls.find((call) => call[1] === "commit-tree"),
			[
				"git",
				"commit-tree",
				"tree1",
				"-p",
				"b".repeat(40),
				"-p",
				layer.head,
				"-m",
				"Merge layer-2 into layer-1 (#2)",
				"-m",
				"Signed-off-by: Claude <noreply@anthropic.com>",
			],
		);
		assert.deepEqual(
			calls.find((call) => call[1] === "push"),
			[
				"git",
				"push",
				"--quiet",
				"https://github.com/o/r",
				"merge1:refs/heads/layer-1",
			],
		);
		assert.equal(
			calls.some((call) => call.some((arg) => arg.endsWith("/merge"))),
			false,
		);
	});

	it("refuses a layer whose branch moved past its reviewed head", () => {
		const { gh, calls } = recorded({ "refs/heads/layer-2": "c".repeat(40) });
		assert.deepEqual(gh.mergeLayer?.(layer), {
			status: "failed",
			message: "Head branch was modified",
		});
		assert.equal(
			calls.some((call) => call[1] === "push"),
			false,
		);
	});
});

describe("merge method", () => {
	const rules = (methods: string[]) =>
		JSON.stringify([
			{ type: "pull_request", parameters: { allowed_merge_methods: methods } },
		]);
	it("uses merge commits only when the repository and the main ruleset both allow them", () => {
		assert.equal(allowedMethod(true, rules(["merge"])), "merge");
		assert.equal(allowedMethod(true, rules(["squash"])), "squash");
		assert.equal(allowedMethod(false, rules(["merge"])), "squash");
		assert.equal(allowedMethod(true, "[]"), "merge");
	});
});

describe("command runner", () => {
	it("throws the command's stderr, where gh prints GitHub's refusal", () => {
		assert.throws(
			() =>
				runCommand(
					process.execPath,
					"-e",
					"process.stderr.write('gh: Merging stacked PRs via this endpoint is not supported. (HTTP 403)\\n'); process.exit(1)",
				),
			{
				message:
					"gh: Merging stacked PRs via this endpoint is not supported. (HTTP 403)",
			},
		);
	});

	it("returns stdout when the command succeeds", () => {
		assert.equal(
			runCommand(process.execPath, "-e", "process.stdout.write('ok')"),
			"ok",
		);
	});
});
