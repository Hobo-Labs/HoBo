import { observeQueue } from "../../src/planner.js";
import type { ReadinessObservation } from "../../src/readiness.js";

export const observedAt = "2026-11-06T12:00:00Z";
export const queue = observeQueue({
	repository: "example/app",
	baseRef: "main",
	baseSha: "a".repeat(40),
	observedAt,
	entries: [1, 2, 3].map((number) => ({
		number,
		headSha: String(number).repeat(40),
		headRef: `pr-${number}`,
		enqueuedAt: observedAt,
		baseRef: number === 2 ? "pr-1" : "main",
		dependsOn: number === 2 ? [1] : [],
		changedPaths: ["pkg/a.ts"],
	})),
});
const [first, second] = queue.entries;
if (!first || !second) throw new Error("missing stack");
export const parent = first;
export const entry = second;
export const current: ReadinessObservation = {
	entry,
	queue,
	diff: {
		baseSha: parent.headSha,
		headSha: entry.headSha,
		complete: true,
		paths: ["pkg/a.ts", "shared.lock"],
	},
	state: "open",
	checks: "success",
	ejected: false,
	review: "required",
	threads: [{ resolved: true, stale: true }],
	scope: {
		workspace: "pkg",
		requiredShared: new Set(["shared.lock"]),
		generated: new Set(["other/gen.ts"]),
		ownership: new Set(["CODEOWNERS"]),
	},
	reminders: { sent: 0, cooldownMs: 60000, quiet: false },
};
