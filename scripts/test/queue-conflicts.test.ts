import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import type { Http, JsonValue } from "../ci/ci-health.mts";
import {
	commentOnConflicts,
	evaluate,
	type Recorded,
	stuckEntries,
	type Thresholds,
	withEntryMerges,
} from "../ci/merge-flow-metrics.mts";
import { type ConflictingFiles, gitConflicts } from "../ci/queue-conflicts.mts";

const thresholds: Thresholds = {
	windowHours: 24,
	minIntervalMinutes: 20,
	slowGapMinutes: 30,
	maxLandingGapMinutes: 60,
	maxStackLayers: 20,
	maxStackAgeHours: 6,
	maxQueueDwellP90Minutes: 60,
	maxRunlessEntryMinutes: 10,
	maxQueueStallMinutes: 30,
	maxHealthReportAgeHours: 48,
	maxRunnerWaitMinutes: 8,
};

const at = (clock: string) => `2026-12-23T${clock}:00Z`;
const recorded: Recorded = {
	repository: "o/r",
	windowStart: at("00:00"),
	windowEnd: at("18:50"),
	landed: [],
	open: [7195, 7204].map((number) => ({
		number,
		base: "main",
		head: `b${number}`,
		draft: false,
		createdAt: at("17:00"),
	})),
	removals: [],
	enqueues: [
		{ number: 7195, at: at("18:01") },
		{ number: 7204, at: at("18:10") },
	],
	runs: [
		{
			event: "merge_group",
			conclusion: "in_progress",
			baseRefs: ["main"],
			branch: `gh-readonly-queue/main/pr-7204-${"a".repeat(40)}`,
			createdAt: at("18:12"),
		},
	],
	truncated: false,
};

function fakeGithub(refuse = false) {
	const comments: { body: string }[] = [];
	const paths: string[] = [];
	const http: Http = {
		token: "",
		requests: () => 0,
		allowance: () => undefined,
		raw: () => Promise.reject(new Error("unused")),
		async github(path, request): Promise<JsonValue> {
			paths.push(path);
			if (request) {
				if (refuse) throw new Error("403 Resource not accessible");
				comments.push(JSON.parse(request.body ?? "{}") as { body: string });
				return {};
			}
			if (path.includes("/comments?")) return comments;
			if (path.includes("/compare/"))
				return {
					base_commit: {
						sha: (path.includes("/compare/main...") ? "b" : "a").repeat(40),
					},
					merge_base_commit: { sha: "c".repeat(40) },
				};
			return { head: { sha: "d".repeat(40) } };
		},
	};
	return { http, comments, paths };
}

async function measure(
	files: ConflictingFiles,
	refuse = false,
	queue: Recorded = recorded,
) {
	const github = fakeGithub(refuse);
	const report = evaluate(
		await withEntryMerges(github.http, queue, thresholds, files),
		{
			thresholds,
			generatedAt: recorded.windowEnd,
			requests: 0,
			dryRun: false,
		},
	);
	const comment = () =>
		commentOnConflicts(github.http, report, stuckEntries(queue, thresholds));
	const { state, summary, evidence } = report.signals.M4;
	return { ...github, comment, state, summary, evidence: evidence.join("\n") };
}

describe("M4 for a stuck queue entry", () => {
	it("names the files of one that conflicts with main and says to merge main in", async () => {
		const m4 = await measure(() => ["docs/reference/cli-verbs.md"]);
		assert.equal(m4.state, "breach");
		assert.match(m4.summary, /#7195 \(conflicts with main\)$/u);
		assert.match(
			m4.evidence,
			/conflicts with main in `docs\/reference\/cli-verbs\.md`.*merge main into its branch, push,.*--pr=7195/u,
		);
		assert.doesNotMatch(m4.evidence, /close #|reopen/u);
	});

	it("keeps the close and reopen advice for one that merges, and leaves no comment", async () => {
		const m4 = await measure(() => []);
		assert.equal(m4.state, "breach");
		assert.match(m4.evidence, /close #7195 .*then reopen it/u);
		assert.doesNotMatch(`${m4.summary}${m4.evidence}`, /conflict/u);
		assert.deepEqual(await m4.comment(), []);
		assert.deepEqual(m4.comments, []);
	});

	it("says when the conflict could not be read, instead of calling the entry clean", async () => {
		const m4 = await measure(() => {
			throw new Error("git fetch failed");
		});
		assert.match(
			m4.evidence,
			/close #7195 .*could not be read: git fetch failed/u,
		);
		assert.deepEqual(await m4.comment(), []);
	});

	it("comments once for each time the entry is queued", async () => {
		const m4 = await measure(() => ["a.ts"]);
		assert.deepEqual(await m4.comment(), [
			"#7195: commented on its conflict with main",
		]);
		assert.deepEqual(await m4.comment(), [
			"#7195: already commented on its conflict with main",
		]);
		assert.equal(m4.comments.length, 1);
		assert.match(m4.comments[0]?.body ?? "", /`a\.ts`/u);
		assert.ok(
			m4.paths.some((path) =>
				path.includes(`since=${encodeURIComponent(at("18:01"))}`),
			),
		);
	});

	it("reports a comment GitHub refuses without losing the alert", async () => {
		const m4 = await measure(() => ["a.ts"], true);
		assert.match(
			(await m4.comment()).join("\n"),
			/^::warning title=queue conflict comment failed::#7195: 403/u,
		);
	});
});

describe("M4 for an entry that conflicts with one ahead of it", () => {
	const queueBehind = (ahead: number): Recorded => {
		const numbers = Array.from({ length: ahead }, (_, index) => 7100 + index);
		return {
			...recorded,
			open: [
				...recorded.open,
				...numbers.map((number) => ({
					number,
					base: "main",
					head: `feature/${number}`,
					draft: false,
					createdAt: at("17:00"),
				})),
			],
			enqueues: [
				...recorded.enqueues,
				...numbers.map((number) => ({ number, at: at("18:00") })),
			],
			runs: [
				...recorded.runs,
				...numbers.map((number) => ({
					event: "merge_group" as const,
					conclusion: "in_progress",
					baseRefs: ["main"],
					branch: `gh-readonly-queue/main/pr-${number}-${"a".repeat(40)}`,
					createdAt: at("18:01"),
				})),
			],
		};
	};
	const conflictsAhead: ConflictingFiles = ({ main }) =>
		main === "a".repeat(40) ? ["recipes.test.ts"] : [];

	it("names that entry and says to wait for it, in the issue and in the comment", async () => {
		const m4 = await measure(conflictsAhead, false, queueBehind(1));
		assert.match(m4.summary, /#7195 \(conflicts with #7100\)$/u);
		assert.match(
			m4.evidence,
			/conflicts with #7100 ahead of it in the queue in `recipes\.test\.ts`.*take #7195 out.*wait until #7100 lands, merge main into its branch/u,
		);
		assert.doesNotMatch(m4.evidence, /close #7195|conflicts with main/u);
		assert.ok(
			m4.paths.some((path) => path.includes("/compare/feature%2F7100...")),
		);
		assert.deepEqual(await m4.comment(), [
			"#7195: commented on its conflict with #7100",
		]);
		assert.match(
			m4.comments[0]?.body ?? "",
			/conflicts with #7100.*wait until #7100 lands/su,
		);
	});

	it("tries no entry queued behind it", async () => {
		const m4 = await measure(conflictsAhead);
		assert.doesNotMatch(m4.evidence, /conflict/u);
		assert.ok(!m4.paths.some((path) => path.includes("/compare/b7204")));
	});

	it("stops after 20 merges and says that it did not try the rest", async () => {
		const m4 = await measure(() => [], false, queueBehind(21));
		assert.equal(
			m4.paths.filter((path) => path.includes("/compare/feature")).length,
			20,
		);
		assert.match(m4.evidence, /could not be read: #7120 was not tried/u);
	});
});

describe("the merge M4 tries", () => {
	it("returns the conflicting files, and none when both sides merge", () => {
		const repository = mkdtempSync(join(tmpdir(), "hobo-queue-remote-"));
		const git = (...args: readonly string[]) =>
			execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
		const commit = (from: string, file: string, text: string) => {
			git("checkout", "--quiet", "--detach", from);
			writeFileSync(join(repository, file), text);
			git("add", "--all");
			git("commit", "--quiet", "--message", file);
			return git("rev-parse", "HEAD");
		};
		try {
			git("init", "--quiet");
			git("config", "user.name", "t");
			git("config", "user.email", "t@example.test");
			git("config", "uploadpack.allowFilter", "true");
			git("config", "uploadpack.allowAnySHA1InWant", "true");
			git("commit", "--quiet", "--allow-empty", "--message", "root");
			const base = commit("HEAD", "a b.txt", "base\n");
			const main = commit(base, "a b.txt", "main\n");
			const conflicts = gitConflicts(pathToFileURL(repository).href, "");
			assert.deepEqual(
				conflicts({ base, main, head: commit(base, "a b.txt", "head\n") }),
				["a b.txt"],
			);
			assert.deepEqual(
				conflicts({ base, main, head: commit(base, "other.txt", "head\n") }),
				[],
			);
			assert.throws(
				() => conflicts({ base, main, head: "e".repeat(40) }),
				/git fetch failed/u,
			);
		} finally {
			rmSync(repository, { recursive: true, force: true });
		}
	});
});
