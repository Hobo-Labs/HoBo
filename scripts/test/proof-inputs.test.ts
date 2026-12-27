import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { changedSince, proofInputsVerdict } from "../ci/proof-inputs.mts";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree(
	"**/package.json",
	"packages/**/{model,proof}/**",
	"packages/**/contracts/pacts/*.{json,mts}",
	"packages/internal/economics/{calculator,backend-routing}/data-models/*.cue",
	"packages/internal/economics/calculator/src/_generated/cue/data_models/types.ts",
	"packages/internal/core/sdk/src/grant-window.ts",
	".agents/skills/verify-*/**",
);

const SHA = "a".repeat(40);
const PASSED_AT = "2026-12-26T00:00:00Z";
const DAY_MS = 86_400_000;
const MORE_THAN_A_DAY_LATER = Date.parse(PASSED_AT) + DAY_MS + 1;
const lane = (sha = SHA, at = PASSED_AT) => ({
	id: "state-machine-verification",
	command: "gh workflow run verification.yml --ref main",
	pass: {
		passed: true,
		sha,
		at,
		url: "https://example.test/run",
	},
});

describe("the formal proof signal", () => {
	const after = (...changed: readonly string[]) =>
		proofInputsVerdict(lane(), MORE_THAN_A_DAY_LATER, () => changed);

	it("opens once the pass is over a day old and an input changed, and names its proofs", () => {
		const verdict = after("scripts/ci/github-allowance.mts");
		assert.equal(verdict.state, "breach");
		assert.ok(verdict.evidence.includes("`verify-ci-pool-routing`"));
		assert.match(verdict.evidence.at(-1) ?? "", /gh workflow run/u);
	});

	it("stays clear for a day after a pass, still naming the changed proofs", () => {
		const verdict = proofInputsVerdict(
			lane(),
			Date.parse(PASSED_AT) + DAY_MS,
			() => ["scripts/ci/github-allowance.mts"],
		);
		assert.equal(verdict.state, "clear");
		assert.ok(verdict.evidence.includes("`verify-ci-pool-routing`"));
	});

	it("opens when the time of the pass is unreadable", () => {
		const verdict = proofInputsVerdict(
			lane(SHA, ""),
			MORE_THAN_A_DAY_LATER,
			() => ["scripts/ci/github-allowance.mts"],
		);
		assert.equal(verdict.state, "breach");
	});

	it("stays clear when nothing changed or no proof reads what did", () => {
		assert.equal(after().state, "clear");
		assert.equal(after("docs/ci/health-monitor.md").state, "clear");
	});

	it("opens for every proof when a shared input changed or the lane never passed", () => {
		assert.match(
			after("scripts/checks/state-machine.sh").summary,
			/inputs of every proof changed/u,
		);
		assert.equal(
			proofInputsVerdict({ ...lane(), pass: undefined }, MORE_THAN_A_DAY_LATER)
				.state,
			"breach",
		);
	});
});

describe("what changed on main since the last pass", () => {
	let dir: string;
	const git = (repo: string, ...args: readonly string[]) =>
		execFileSync(
			"git",
			[
				"-C",
				join(dir, repo),
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.test",
				...args,
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		).trim();
	const commit = (path: string) => {
		writeFileSync(join(dir, "origin", path), path);
		git("origin", "add", "-A");
		git("origin", "commit", "-q", "-m", path);
		return git("origin", "rev-parse", "HEAD");
	};
	let passed: string;

	before(() => {
		dir = mkdtempSync(join(tmpdir(), "proof-inputs-"));
		mkdirSync(join(dir, "origin"));
		git("origin", "init", "-q", "-b", "main");
		commit("kept");
		passed = commit("removed");
		git("origin", "rm", "-q", "removed");
		commit("é added");
		execFileSync("git", [
			"clone",
			"-q",
			"--depth=1",
			`file://${join(dir, "origin")}`,
			join(dir, "clone"),
		]);
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	it("fetches the pass into a one-commit checkout and lists added and removed files", () => {
		assert.deepEqual(changedSince(passed, join(dir, "clone")), [
			"removed",
			"é added",
		]);
	});

	it("refuses a sparse checkout, a commit that is gone and a pass without a commit", () => {
		git("clone", "sparse-checkout", "set", "docs");
		assert.throws(() => changedSince(passed, join(dir, "clone")), /sparse/u);
		git("clone", "sparse-checkout", "disable");
		assert.throws(() => changedSince(SHA, join(dir, "clone")));
		assert.throws(() => changedSince("", join(dir, "clone")), /no commit/u);
	});
});
