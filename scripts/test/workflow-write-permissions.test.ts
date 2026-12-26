import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	gitRepo,
	type SparseRepo,
} from "../checks/sparse-checkout-closure.mts";
import { writePermissionFindings } from "../checks/workflow-write-permissions.mts";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree("packages/internal/**/*.{ts,sh,yml}");

const repo = gitRepo(join(import.meta.dirname, "..", ".."));

function withFile(
	path: string,
	change: (text: string) => string,
	from: SparseRepo = repo,
): SparseRepo {
	const before = from.read(path) ?? "";
	const after = change(before);
	assert.notEqual(after, before, `${path} did not change`);
	return {
		files: new Set([...from.files, path]),
		read: (name) => (name === path ? after : from.read(name)),
	};
}

const HEALTH = ".github/workflows/ci-health.yml";

describe("workflow jobs hold the permissions their GitHub writes need", () => {
	it("accepts the repository", () => {
		assert.deepEqual(writePermissionFindings(repo), []);
	});

	it("refuses CI health without the pull request permission", () => {
		assert.deepEqual(
			writePermissionFindings(
				withFile(HEALTH, (text) =>
					text.replace("      pull-requests: write\n", ""),
				),
			),
			[
				"ci-health.yml: job merge-flow reaches scripts/ci/queue-conflicts.mts, which writes to a pull request, but the job has no pull-requests: write permission",
			],
		);
	});

	for (const [file, permission, job, script] of [
		["ci-health.yml", "issues", "main-red", "main-red"],
		["pr-supersession.yml", "pull-requests", "supersession", "pr-supersession"],
		["merge-queue-reaper.yml", "actions", "recovery", "merge-queue-reaper"],
		["hobo-ci.yml", "contents", "lint-cache-seed", "lint-cache-seed"],
	] as const)
		it(`refuses ${script} without ${permission}: write`, () => {
			const findings = writePermissionFindings(
				withFile(`.github/workflows/${file}`, (text) =>
					text.replaceAll(`${permission}: write`, `${permission}: read`),
				),
			);
			assert.ok(
				findings.some(
					(finding) =>
						finding.startsWith(
							`${file}: job ${job} reaches scripts/ci/${script}.mts`,
						) && finding.endsWith(`no ${permission}: write permission`),
				),
				findings.join("\n"),
			);
		});

	it("refuses a write that does not say what it writes", () => {
		assert.match(
			writePermissionFindings(
				withFile("scripts/ci/queue-conflicts.mts", (text) =>
					text.replace('\t\twrites: "pull request",\n', ""),
				),
			).join("\n"),
			/^scripts\/ci\/queue-conflicts\.mts: a GitHub API write does not say what it writes/u,
		);
	});

	it("follows a script a local action or a shell script starts", () => {
		const started = [
			"      - uses: ./.github/actions/planted",
			"      - run: bash scripts/ci/planted.sh",
		];
		for (const step of started) {
			const planted = [
				[
					".github/workflows/planted.yml",
					`permissions:\n  contents: read\njobs:\n  planted:\n    steps:\n${step}\n`,
				],
				[
					".github/actions/planted/action.yml",
					"runs:\n  using: composite\n  steps:\n    - run: node scripts/ci/pr-supersession.mts\n",
				],
				["scripts/ci/planted.sh", "node scripts/ci/pr-supersession.mts\n"],
			].reduce(
				(from, [path = "", text = ""]) => withFile(path, () => text, from),
				repo,
			);
			assert.match(
				writePermissionFindings(planted).join("\n"),
				/^planted\.yml: job planted reaches scripts\/ci\/pr-supersession\.mts/u,
				step,
			);
		}
	});
});
