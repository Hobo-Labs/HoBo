import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { provenTreeBase } from "../../../../scripts/ci/proven-tree.mts";
import { laneEnv, loadLanes } from "../../../../scripts/ci/ci-lanes.mts";

const paths = ["workspace-input", "script-input", "verification-input"];
const subsets = Array.from({ length: 2 ** paths.length }, (_, bits) =>
	paths.filter((_, index) => (bits & (1 << index)) !== 0),
);
const base = "1".repeat(40);
const proven = "2".repeat(40);
const tree = "3".repeat(40);

for (const groupDelta of subsets) {
	for (const prDelta of subsets) {
		for (const evidence of [false, true]) {
			const git = (args: readonly string[]) => {
				switch (args[0]) {
					case "cat-file":
						return "";
					case "rev-parse":
						return evidence ? tree : "4".repeat(40);
					case "merge-base":
						return "";
					case "diff":
						return (args.includes(base) ? groupDelta : prDelta).join("\0");
					default:
						throw new Error(`unexpected git command: ${args.join(" ")}`);
				}
			};
			const actual = provenTreeBase({
				base,
				proven,
				tree,
				git,
				verifyOnly: true,
			});
			const reusable =
				evidence && prDelta.every((path) => groupDelta.includes(path));
			assert.equal(actual.base, reusable ? proven : "");
		}
	}
}

for (const lane of loadLanes("scripts/ci/lanes")) {
	for (const event of ["pull_request", "merge_group"]) {
		const from = laneEnv(
			{ EVENT_NAME: event, CI_BASE: base, CI_VERIFIED_PR_BASE: proven },
			lane,
		).CI_BASE;
		const shared = [
			"state-machine-verification",
			"scripts-tests",
			"workspace-tests",
		].includes(lane.id);
		assert.equal(
			from,
			event === "merge_group" && shared ? proven : base,
			lane.id,
		);
	}
}

const list = (...args: string[]) =>
	execFileSync(
		"bash",
		["scripts/checks/all-state-machines.sh", "--list", ...args],
		{
			encoding: "utf8",
		},
	)
		.trim()
		.split("\n")
		.filter(Boolean);
const focused = [
	"verify-ci-pool-routing",
	"verify-dev-bootstrap",
	"verify-yard-funded-admission",
];
for (const selection of [[], focused]) {
	for (const shardCount of [1, 2, 3]) {
		const shards = Array.from({ length: shardCount }, (_, shard) =>
			list(`--shard=${shard}/${shardCount}`, ...selection),
		);
		assert.deepEqual(shards.flat().sort(), list(...selection).sort());
	}
}
const fixture = mkdtempSync(join(tmpdir(), "hobo-planned-skills-"));
try {
	writeFileSync(
		join(fixture, "mise"),
		"#!/usr/bin/env sh\ncommand -v python3\n",
		{ mode: 0o755 },
	);
	writeFileSync(
		join(fixture, "node"),
		"#!/usr/bin/env sh\nprintf '%s\\n' /fixture/tla2tools.jar /fixture/python-z3\n",
		{ mode: 0o755 },
	);
	writeFileSync(
		join(fixture, "pnpm"),
		'#!/usr/bin/env sh\nif [ "$2" = verify:state-machines ]; then\n  test "$TLA2TOOLS" = /fixture/tla2tools.jar && test "$BUDGET_Z3_PYTHONPATH" = /fixture/python-z3 || exit 1\n  printf \'%s\\n\' "$@"\nfi\n',
		{ mode: 0o755 },
	);
	const plan = join(fixture, "skills");
	writeFileSync(plan, `${focused.join(" ")}\n`);
	const output = execFileSync(
		"bash",
		["scripts/ci/lanes/state-machine-verification.sh"],
		{
			encoding: "utf8",
			env: {
				...process.env,
				CI_BASE: "",
				EVENT_NAME: "merge_group",
				LANE_SHARD: "0",
				LANE_SHARDS: "3",
				PATH: `${fixture}${delimiter}${process.env.PATH ?? ""}`,
				STATE_MACHINE_PLAN: plan,
			},
		},
	);
	assert.deepEqual(output.trim().split("\n").slice(-focused.length), focused);
} finally {
	rmSync(fixture, { recursive: true, force: true });
}
console.log(
	"PR delta model cases, lane eligibility, and real shard partitions agree.",
);
