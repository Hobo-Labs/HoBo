import { describe, expect, it } from "vitest";
import {
	collectPullEvidence,
	createEvidenceScheduler,
	type EvidenceRead,
	githubEvidenceRead,
} from "../src/relay.js";

const target = { repository: "acme/app", installationId: 24 };
const ref = { repo: { full_name: target.repository }, sha: "a".repeat(40) };
const pull = {
	number: 3,
	base: ref,
	head: { ...ref, sha: "b".repeat(40) },
	state: "open" as const,
	draft: false,
	merged: false,
	changed_files: 1,
	updated_at: "2026-01-01T00:00:00Z",
};
const file = {
	filename: "src/service.ts",
	status: "modified" as const,
	additions: 1,
	deletions: 1,
	patch: "@@ -4,2 +4,2 @@\n context\n-old\n+new",
};
const signal = new AbortController().signal;
const fixture: EvidenceRead = async (_, path) =>
	path.includes("/files?") ? [file] : path.includes("pulls?") ? [pull] : pull;

describe("read-only pull evidence", () => {
	it("restricts the installation transport to GET on the connected repository", async () => {
		const calls: unknown[] = [];
		const read = githubEvidenceRead({
			request: async (...args) => {
				calls.push(args);
				return Response.json(pull);
			},
		});
		const path = "/repos/acme/app/pulls/3";
		expect(await read(target, path, signal)).toEqual(pull);
		for (const invalid of [
			"/repos/acme/other/pulls/3",
			`${path}/../../actions`,
			`${path}/reviews`,
		])
			await expect(read(target, invalid, signal)).rejects.toThrow("route");
		expect(calls).toEqual([[24, path, "GET", undefined, undefined, signal]]);
	});
	it("pins both revisions and captures added lines with rename and deletion paths", async () => {
		const data = await collectPullEvidence(
			async (_, path) =>
				path.includes("/files?")
					? [
							{ ...file, status: "renamed", previous_filename: "old.ts" },
							{
								...file,
								status: "removed",
								filename: "gone.ts",
								additions: 0,
								patch: "@@ -1 +0,0 @@\n-old",
							},
						]
					: { ...pull, changed_files: 2 },
			target,
			3,
			signal,
		);
		expect(data).toMatchObject({
			paths: ["gone.ts", "old.ts", "src/service.ts"],
			review: {
				baseSha: ref.sha,
				headSha: pull.head.sha,
				complete: true,
				files: [
					{ path: file.filename, lines: [{ line: 5, text: "new" }] },
					{ path: "gone.ts", lines: [] },
				],
			},
		});
	});
	it.each([
		{ patch: "@@ -2 +2 @@\n+new" },
		{ patch: undefined },
		{ filename: ".env.test" },
		{ patch: file.patch.replace("new", "secret=canary") },
	])("declines incomplete or sensitive patches", async (override) => {
		const evidence = await collectPullEvidence(
			async (_, path) =>
				path.includes("/files?") ? [{ ...file, ...override }] : pull,
			target,
			3,
			signal,
		);
		expect(evidence?.review).toMatchObject({ complete: false, files: [] });
		expect(JSON.stringify(evidence)).not.toContain("canary");
	});
	it.each([
		{ state: "closed" },
		{ draft: true },
		{ head: { ...ref, repo: null } },
		{ changed_files: 101 },
	])("never reads files for ineligible changes", async (override) => {
		const calls: string[] = [];
		const data = await collectPullEvidence(
			async (_, path) => {
				calls.push(path);
				return { ...pull, ...override };
			},
			target,
			3,
			signal,
		);
		expect(calls).toEqual(["/repos/acme/app/pulls/3"]);
		expect(data?.review.complete).toBe(false);
	});
	it("drops snapshots when the head changed between page reads", async () => {
		let reads = 0;
		const data = await collectPullEvidence(
			async (_, path) => {
				if (path.includes("/files?")) return [file];
				return reads++ ? { ...pull, head: ref } : pull;
			},
			target,
			3,
			signal,
		);
		expect(data).toBeUndefined();
	});
	it("requests bounded pages and rejects repeated filenames", async () => {
		const paths: string[] = [];
		const data = await collectPullEvidence(
			async (_, path) => {
				paths.push(path);
				return path.includes("/files?")
					? Array(50).fill(file)
					: { ...pull, changed_files: 100 };
			},
			target,
			3,
			signal,
		);
		expect(paths[2]).toBe("/repos/acme/app/pulls/3/files?per_page=50&page=2");
		expect(data?.review.complete).toBe(false);
	});
});

describe("isolated evidence schedules", () => {
	it("suppresses self-events and retries, rechecks changed heads and isolates a failed role", async () => {
		let now = 10;
		let head = pull.head;
		const reviewed: string[] = [];
		const failed: string[] = [];
		const schedule = { enabled: () => true, intervalMs: 10000 };
		const scheduler = createEvidenceScheduler({
			read: async (connection, path, sig) =>
				path.endsWith("/3")
					? { ...pull, head }
					: fixture(connection, path, sig),
			events: {
				ownActorId: 3,
				verify: (_, signature) => signature === "valid",
			},
			now: () => now,
			schedules: {
				review: {
					...schedule,
					run: async (evidence) => {
						reviewed.push(evidence.review.headSha);
					},
				},
				analytics: {
					...schedule,
					run: async () => {
						throw new Error("canary");
					},
				},
				issues: {
					...schedule,
					enabled: () => false,
					run: async () => {
						throw new Error("disabled");
					},
				},
			},
			onFailure: (role) => failed.push(role),
		});
		const payload = (sender: number) =>
			Buffer.from(
				JSON.stringify({
					sender: { id: sender },
					installation: { id: 24 },
					repository: ref.repo,
					pull_request: { number: 3 },
				}),
			);
		await scheduler.pass(target);
		expect(scheduler.receive("pull_request", payload(1), "bad")).toBe(false);
		expect(scheduler.receive("pull_request", payload(3), "valid")).toBe(false);
		expect(scheduler.receive("pull_request", payload(1), "valid")).toBe(true);
		expect(scheduler.receive("pull_request", payload(1), "valid")).toBe(false);
		await scheduler.pass(target);
		head = { ...ref, sha: "c".repeat(40) };
		now += 10001;
		await scheduler.pass(target);
		scheduler.close();
		now += 10001;
		await scheduler.pass(target);
		expect(reviewed).toEqual([pull.head.sha, head.sha]);
		expect(failed).toEqual(["analytics", "analytics"]);
	});
	it("aborts a blocked read on shutdown", async () => {
		let captured: AbortSignal | undefined;
		const scheduler = createEvidenceScheduler({
			read: async (_, __, sig) => {
				captured = sig;
				return new Promise((resolve) =>
					sig.addEventListener("abort", () => resolve([])),
				);
			},
			schedules: {
				review: { enabled: () => true, intervalMs: 20000, run: async () => {} },
			},
		});
		const pass = scheduler.pass(target);
		scheduler.close();
		await pass;
		expect(captured?.aborted).toBe(true);
	});
});
