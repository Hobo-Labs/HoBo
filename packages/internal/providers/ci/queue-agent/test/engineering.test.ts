import { type JobWindow, observeQueue } from "@hobo/ci-agent-core";
import { expect, it, vi } from "vitest";
import {
	createEngineeringSchedules,
	type EngineeringEvidence,
	type EngineeringHost,
	type EngineeringIntent,
} from "../src/engineering.js";
import type { PullTarget } from "../src/publication.js";

const target: PullTarget = {
	installation: 1,
	botId: 2,
	appId: 3,
	authorId: 4,
	policy: "v1",
	repository: "acme/app",
	visibility: "private",
	number: 12,
	baseSha: "b".repeat(40),
	revision: "a".repeat(40),
};
const evidence: EngineeringEvidence = {
	installationId: 1,
	state: "open",
	fork: false,
	paths: ["test.ts"],
	review: {
		repository: target.repository,
		number: 12,
		baseSha: target.baseSha,
		headSha: target.revision,
		complete: true,
		files: [{ path: "test.ts", lines: [{ line: 4, text: "test.skip()" }] }],
	},
};
const finding = {
	path: "test.ts",
	line: 4,
	category: "tests",
	severity: "medium",
	confidence: 90,
	evidence: "test.skip",
	observed: "skipped",
	expected: "tested",
	impact: "missing coverage",
	fix: "enable test",
};
const signal = new AbortController().signal;
function fixture() {
	const intents: EngineeringIntent[] = [];
	const run = vi.fn(async () => ({
		text: JSON.stringify({ findings: [finding] }),
	}));
	const current = vi.fn(async () => target);
	const host: EngineeringHost = {
		target: current,
		propose: async (intent) => {
			intents.push(intent);
		},
		review: { intervalMs: 60000, enabled: () => true, runner: { run } },
	};
	return { host, intents, run, current };
}
it("maps review evidence to one bounded intent with no implied publication capability", async () => {
	const { host, intents, run } = fixture();
	const roles = createEngineeringSchedules(host);
	expect(Object.keys(roles)).toEqual(["review"]);
	await roles.review?.run(evidence, signal);
	expect(run).toHaveBeenCalledOnce();
	expect(intents).toHaveLength(1);
	expect(intents[0]).toMatchObject({
		action: "ci.review",
		number: 12,
		repository: target.repository,
		revision: target.revision,
		line: 4,
	});
});
it("checks the revision again before proposing", async () => {
	const { host, current, intents } = fixture();
	current
		.mockResolvedValueOnce(target)
		.mockResolvedValueOnce({ ...target, revision: "f".repeat(40) });
	await expect(
		createEngineeringSchedules(host).review?.run(evidence, signal),
	).rejects.toThrow("target changed");
	expect(intents).toEqual([]);
});
it("rejects a wrong installation before inference", async () => {
	const { host, run } = fixture();
	await expect(
		createEngineeringSchedules(host).review?.run(
			{ ...evidence, installationId: 2 },
			signal,
		),
	).rejects.toThrow("target changed");
	expect(run).not.toHaveBeenCalled();
});
it("rechecks inference authority after reading prior findings", async () => {
	const { host, run } = fixture();
	let enabled = true;
	const roles = createEngineeringSchedules({
		...host,
		review: {
			enabled: () => enabled,
			intervalMs: 60000,
			runner: { run },
			known: async () => {
				enabled = false;
				return new Set();
			},
		},
	});
	await expect(roles.review?.run(evidence, signal)).rejects.toThrow("revoked");
	expect(run).not.toHaveBeenCalled();
});
it("skips fork, draft and incomplete changes", async () => {
	const { host, run } = fixture();
	const roles = createEngineeringSchedules(host);
	for (const override of [
		{ fork: true },
		{ state: "draft" },
		{ review: { ...evidence.review, complete: false } },
	])
		await roles.review?.run({ ...evidence, ...override }, signal);
	expect(run).not.toHaveBeenCalled();
});

it("derives readiness only from the revision and queue being reviewed", async () => {
	const { host, intents } = fixture();
	const observedAt = "2026-11-06T12:00:00Z";
	const queue = observeQueue({
		repository: target.repository,
		baseRef: "main",
		baseSha: target.baseSha,
		observedAt,
		entries: [
			{
				number: 12,
				headSha: target.revision,
				headRef: "feature",
				enqueuedAt: observedAt,
				baseRef: "main",
				dependsOn: [],
				changedPaths: ["test.ts"],
			},
		],
	});
	const [entry] = queue.entries;
	if (!entry) throw new Error("missing fixture");
	const roles = createEngineeringSchedules({
		...host,
		stewardship: {
			intervalMs: 60000,
			enabled: () => true,
			observe: async () => ({
				queue,
				entry,
				state: "open",
				checks: "failure",
				ejected: false,
				review: "required",
				threads: [],
				scope: {
					workspace: "pkg",
					requiredShared: new Set<string>(),
					generated: new Set<string>(),
					ownership: new Set<string>(),
				},
				reminders: { quiet: false, sent: 0, cooldownMs: 1 },
			}),
		},
	});
	await roles.stewardship?.run(evidence, signal);
	expect(intents).toHaveLength(1);
	expect(intents[0]).toMatchObject({
		action: "ci.readiness",
		number: 12,
		body: expect.stringContaining("repair failing checks"),
	});
});

function batch(startMs: number, durationMs: number): JobWindow {
	return {
		startMs,
		endMs: startMs + 100,
		samples: Array.from({ length: 20 }, (_, i) => ({
			runId: startMs + i + 1,
			attempt: 1,
			startedMs: startMs + i,
			runner: "private",
			route: "internal",
			available: true,
			fallback: false,
			cache: "warm",
			conclusion: "success",
			queueMs: 1,
			durationMs,
			costMicros: null,
		})),
	};
}

it("keeps workflow analytics separate from authorized issue proposals", async () => {
	const { host, intents } = fixture();
	const report = vi.fn(async () => {});
	const scope = {
		...target,
		workflow: "ci.yml",
		job: "check",
		problem: "runtime" as const,
	};
	const schedule = {
		enabled: () => true,
		intervalMs: 60000,
		observe: async () => ({
			scope,
			baseline: batch(0, 10),
			current: batch(100, 35),
			source:
				"on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true",
		}),
	};
	const roles = createEngineeringSchedules({
		...host,
		analytics: { ...schedule, report },
		issues: schedule,
	});
	await roles.analytics?.run(evidence, signal);
	expect(report).toHaveBeenCalledOnce();
	expect(intents).toHaveLength(0);
	await roles.issues?.run(evidence, signal);
	expect(intents).toHaveLength(1);
	expect(intents[0]).toMatchObject({
		action: "ci.issue",
		revision: target.revision,
	});
	scope.installation++;
	await roles.issues?.run(evidence, signal);
	expect(intents).toHaveLength(1);
});

it("retires closed work without requesting inference, writing or resolving a live publication target", async () => {
	const { host, intents, current, run } = fixture();
	const retired = vi.fn(async () => {});
	const schedules = createEngineeringSchedules({
		...host,
		stewardship: {
			intervalMs: 10000,
			enabled: () => true,
			retired,
			observe: async () => {
				throw new Error("unexpected readiness scan");
			},
		},
	});
	const closed = {
		...evidence,
		state: "merged",
		review: { ...evidence.review, complete: false, files: [] },
	};
	await schedules.review?.run(closed, signal);
	await schedules.stewardship?.run(closed, signal);
	expect(retired).toHaveBeenCalledOnce();
	expect(current).not.toHaveBeenCalled();
	expect(run).not.toHaveBeenCalled();
	expect(intents).toHaveLength(0);
});
