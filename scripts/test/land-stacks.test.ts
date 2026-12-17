import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type Gh,
	land,
	type MergeMethod,
	type Pull,
	parseArgs,
	plan,
	stacks,
} from "../dev/land-stacks.mts";

const pull = (
	number: number,
	base: string,
	draft = false,
	branch = `layer-${number}`,
): Pull => ({
	number,
	title: `layer ${number}`,
	branch,
	base,
	head: `${number}`.padStart(40, "a"),
	draft,
});

const chain = (...numbers: number[]) =>
	numbers.map((number, index) =>
		pull(number, index === 0 ? "main" : `layer-${numbers[index - 1]}`),
	);

function fake(pulls: Pull[], method: MergeMethod, refuse = new Set<number>()) {
	const merges: Array<{ number: number; head: string; message: string }> = [];
	const queued: Array<{ number: number; method: MergeMethod }> = [];
	const gh: Gh = {
		pulls: () => pulls,
		mergeMethod: () => method,
		signoff: () => "Signed-off-by: Local <local@example.com>",
		merge(target, head, _method, _title, message) {
			if (refuse.has(target.number)) return undefined;
			merges.push({ number: target.number, head, message });
			return `merged-${target.number}`.padEnd(40, "0");
		},
		enqueue: (target, how) =>
			queued.push({ number: target.number, method: how }),
		sleep: () => {},
	};
	return { gh, merges, queued };
}

describe("stack discovery", () => {
	it("follows each chain from its main-based bottom and stops at forks", () => {
		const pulls = [
			...chain(1, 2, 3),
			pull(4, "layer-3"),
			pull(5, "layer-3"),
			pull(6, "main"),
		];
		const found = stacks(pulls);
		assert.deepEqual(
			found.map((stack) => [
				stack.bottom.number,
				stack.layers.map((layer) => layer.number),
			]),
			[
				[1, [2, 3]],
				[6, []],
			],
		);
	});

	it("folds only the ready layers below the first draft", () => {
		const [bottom, ...layers] = chain(1, 2, 3, 4);
		assert.ok(bottom);
		const drafted = layers.map((layer) =>
			layer.number === 3 ? { ...layer, draft: true } : layer,
		);
		const result = plan({ bottom, layers: drafted });
		assert.deepEqual(
			result.fold.map((layer) => layer.number),
			[2],
		);
		assert.deepEqual(
			result.held.map((layer) => layer.number),
			[3, 4],
		);
		assert.deepEqual(plan({ bottom, layers: drafted }, 0).fold, []);
		assert.deepEqual(
			plan({ bottom: { ...bottom, draft: true }, layers }).fold,
			[],
		);
	});
});

describe("landing", () => {
	it("previews without merging or queueing", () => {
		const { gh, merges, queued } = fake(chain(1, 2, 3), "merge");
		const report = land(gh, { apply: false });
		assert.match(report.join("\n"), /#1 lands with 2 folded layer/u);
		assert.equal(merges.length, 0);
		assert.equal(queued.length, 0);
	});

	it("folds top down so the bottom changes once, then queues one unit", () => {
		const { gh, merges, queued } = fake(chain(1, 2, 3), "merge");
		land(gh, { apply: true });
		assert.deepEqual(
			merges.map((merge) => merge.number),
			[3, 2],
		);
		assert.equal(merges[1]?.head, "merged-3".padEnd(40, "0"));
		assert.match(merges[1]?.message ?? "", /#2 layer 2\n#3 layer 3/u);
		assert.deepEqual(queued, [{ number: 1, method: "merge" }]);
	});

	it("does not queue a unit whose fold stopped", () => {
		const { gh, queued } = fake(chain(1, 2, 3), "squash", new Set([2]));
		const report = land(gh, { apply: true });
		assert.deepEqual(queued, []);
		assert.match(report.join("\n"), /stopped: #2/u);
	});

	it("limits landing to the stack holding the named pull request", () => {
		const { gh, queued } = fake([...chain(1, 2), ...chain(7, 8)], "merge");
		land(gh, { apply: true, only: 8 });
		assert.deepEqual(queued, [{ number: 7, method: "merge" }]);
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
});
