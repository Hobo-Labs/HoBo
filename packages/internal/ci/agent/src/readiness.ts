import type { QueueEntry } from "./_generated/agent_pb.js";
import type { CommitChecks } from "./agent.js";
import type { ObservedQueue } from "./planner.js";

export interface ReadinessObservation {
	entry: QueueEntry;
	queue: ObservedQueue;
	diff: {
		baseSha: string;
		headSha: string;
		complete: boolean;
		paths: readonly string[];
	};
	state: "open" | "draft" | "closed" | "merged";
	checks: CommitChecks["state"] | "flaky";
	ejected: boolean;
	review: "satisfied" | "required" | "changes-requested";
	threads: readonly { resolved: boolean; stale: boolean }[];
	scope: {
		workspace: string;
		requiredShared: ReadonlySet<string>;
		generated: ReadonlySet<string>;
		ownership: ReadonlySet<string>;
	};
	reminders: {
		quiet: boolean;
		cooldownMs: number;
		lastSentAtMs?: number;
		sent: number;
	};
}

function expectedBase({ entry, queue }: ReadinessObservation) {
	if (entry.baseRef === queue.baseRef) return queue.baseSha;
	const matches = queue.entries.filter(
		(other) =>
			entry.dependsOn.includes(other.number) && other.headRef === entry.baseRef,
	);
	return matches.length === 1 ? matches[0]?.headSha : undefined;
}

function summarizePaths({ entry, queue, scope, diff }: ReadinessObservation) {
	const generated: string[] = [];
	const unrelated: string[] = [];
	const ownership: string[] = [];
	const paths = new Set(diff.paths);
	for (const path of paths) {
		if (scope.generated.has(path)) generated.push(path);
		if (scope.ownership.has(path)) ownership.push(path);
		if (
			!path.startsWith(`${scope.workspace}/`) &&
			!scope.requiredShared.has(path)
		)
			unrelated.push(path);
	}
	const overlaps = queue.entries
		.filter(
			(other) =>
				other.number !== entry.number &&
				!entry.dependsOn.includes(other.number) &&
				!other.dependsOn.includes(entry.number) &&
				other.changedPaths.some(
					(path) => paths.has(path) && !scope.requiredShared.has(path),
				),
		)
		.map((other) => other.number);
	return { generated, unrelated, ownership, overlaps };
}

export function assessReadiness(input: ReadinessObservation) {
	const { queue, entry, diff, state, review, threads, checks, reminders } =
		input;
	const key = `ci-readiness:${queue.repository}#${entry.number}`;
	const now = Date.parse(queue.observedAt);
	const elapsedMs = now - Date.parse(entry.enqueuedAt);
	const summary = {
		key,
		headSha: entry.headSha,
		queueAgeMs: Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : null,
		remindersSent: reminders.sent,
	};
	if (state !== "open")
		return { ...summary, status: state, remind: false } as const;
	const queued = queue.entries.find((item) => item.number === entry.number);
	if (
		!diff.complete ||
		!diff.paths.length ||
		diff.headSha !== entry.headSha ||
		diff.baseSha !== expectedBase(input) ||
		(queued &&
			(queued.headSha !== entry.headSha || queued.baseRef !== entry.baseRef))
	) {
		return { ...summary, status: "refresh-evidence", remind: false } as const;
	}
	const evidence = summarizePaths(input);
	const actions: string[] = [];
	const unresolved = threads.filter((t) => !t.resolved);
	if (input.ejected) actions.push("inspect-queue-ejection");
	if (checks === "infrastructure") actions.push("check-runner-availability");
	if (checks === "failure") actions.push("repair-failing-checks");
	if (checks === "flaky") actions.push("investigate-flaky-checks");
	if (evidence.unrelated.length) actions.push("verify-workspace-scope");
	if (review === "changes-requested") actions.push("address-requested-changes");
	if (unresolved.some((t) => !t.stale)) actions.push("address-open-threads");
	if (unresolved.some((t) => t.stale)) actions.push("verify-stale-threads");
	if (evidence.ownership.length) actions.push("verify-ownership");
	if (evidence.overlaps.length) actions.push("coordinate-overlap");
	if (evidence.generated.length) actions.push("verify-generated-files");
	if (review === "required") actions.push("obtain-required-review");
	if (entry.dependsOn.length) actions.push("wait-for-dependencies");
	if (checks === "none") actions.push("verify-check-configuration");
	if (checks === "pending") actions.push("wait-for-checks");
	const next = actions[0];
	const remind =
		!!next &&
		!next.startsWith("wait-") &&
		!reminders.quiet &&
		reminders.cooldownMs >= 0 &&
		(reminders.lastSentAtMs === undefined ||
			now - reminders.lastSentAtMs >= reminders.cooldownMs);
	return {
		...summary,
		...evidence,
		status: "assessed",
		actions,
		next,
		dependsOn: [...entry.dependsOn],
		remind,
	} as const;
}
