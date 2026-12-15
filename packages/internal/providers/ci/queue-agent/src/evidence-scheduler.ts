import { createHash } from "node:crypto";
import { z } from "zod";
import {
	collectPullEvidence,
	type EvidenceRead,
	type PullEvidence,
	repositoryPath,
} from "./evidence.js";
import type { RelayConnection } from "./relay.js";

const roles = ["review", "stewardship", "analytics", "issues"] as const;
type Role = (typeof roles)[number];
interface Schedule {
	intervalMs: number;
	enabled: (connection: RelayConnection) => boolean;
	run: (evidence: PullEvidence, signal: AbortSignal) => Promise<void>;
}

const notice = z.object({
	installation: z.object({ id: z.int().positive() }),
	repository: z.object({ full_name: z.string() }),
	sender: z.object({ id: z.int().positive() }),
	pull_request: z.object({ number: z.int().positive() }).optional(),
});

const keyFor = (target: RelayConnection) =>
	`${target.installationId}:${repositoryPath(target)}`;
export type EvidenceScheduler = ReturnType<typeof createEvidenceScheduler>;

export function createEvidenceScheduler(options: {
	read: EvidenceRead;
	schedules: Partial<Record<Role, Schedule>>;
	queueEnabled?: (connection: RelayConnection) => boolean;
	events?: {
		ownActorId: number;
		verify: (body: Uint8Array, signature: string) => boolean;
	};
	onFailure?: (role: Role | "capture", connection: RelayConnection) => void;
	now?: () => number;
}) {
	const now = options.now ?? Date.now;
	const lifetime = new AbortController();
	const hints = new Map<string, number>();
	const seen = new Set<string>();
	const cursors = new Map<string, number>();
	const due = new Map<string, number>();
	const failures = new Map<string, number>();
	const completed = new Map<string, string>();
	const active = new Set<string>();
	for (const schedule of Object.values(options.schedules)) {
		if (
			!Number.isSafeInteger(schedule.intervalMs) ||
			schedule.intervalMs < 10000 ||
			schedule.intervalMs > 86400000
		)
			throw new Error("Invalid evidence interval");
	}

	function receive(event: string, body: Uint8Array, signature: string) {
		try {
			if (
				!options.events ||
				lifetime.signal.aborted ||
				body.length > 262144 ||
				![
					"pull_request",
					"pull_request_review",
					"pull_request_review_comment",
					"check_run",
					"check_suite",
					"workflow_job",
					"workflow_run",
					"merge_group",
				].includes(event) ||
				options.events.verify(body, signature) !== true
			)
				return false;
			const payload = notice.parse(JSON.parse(new TextDecoder().decode(body)));
			if (payload.sender.id === options.events.ownActorId) return false;
			const key = keyFor({
				installationId: payload.installation.id,
				repository: payload.repository.full_name,
			});
			const digest = createHash("sha256").update(body).digest("hex");
			if (seen.has(digest) || hints.size >= 1024) return false;
			if (seen.size >= 4096) seen.clear();
			seen.add(digest);
			hints.set(key, payload.pull_request?.number ?? 0);
			return true;
		} catch {
			return false;
		}
	}

	function permitted(role: Role, connection: RelayConnection) {
		try {
			return options.schedules[role]?.enabled(connection) === true;
		} catch {
			return false;
		}
	}
	function failed(role: Role | "capture", connection: RelayConnection) {
		try {
			options.onFailure?.(role, connection);
		} catch {
			return;
		}
	}
	async function pass(connection: RelayConnection) {
		const key = keyFor(connection);
		if (lifetime.signal.aborted || active.has(key)) return;
		const hint = hints.get(key);
		const selected = roles.filter(
			(role) =>
				permitted(role, connection) &&
				((due.get(`${key}:${role}`) ?? 0) <= now() || hint !== undefined),
		);
		if (!selected.length) return;
		active.add(key);
		const signal = AbortSignal.any([
			lifetime.signal,
			AbortSignal.timeout(30000),
		]);
		const interrupted = new Promise<void>((resolve) => {
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
		async function capture() {
			const requested = new Map(
				selected.map((role) => [role, cursors.get(`${key}:${role}`) ?? 1]),
			);
			const pages = new Set(requested.values());
			for (const page of pages) {
				signal.throwIfAborted();
				const scheduled = selected.filter(
					(role) => requested.get(role) === page,
				);
				const numbers = new Set<number>();
				if (hint) numbers.add(hint);
				const pulls = z
					.array(z.object({ number: z.int().positive() }))
					.max(5)
					.parse(
						await options.read(
							connection,
							`${repositoryPath(connection)}/pulls?state=open&sort=created&direction=asc&per_page=5&page=${page}`,
							signal,
						),
					);
				for (const pull of pulls) numbers.add(pull.number);
				for (const number of numbers) {
					const evidence = await collectPullEvidence(
						options.read,
						connection,
						number,
						signal,
					);
					if (!evidence) continue;
					for (const role of scheduled) {
						const schedule = options.schedules[role];
						const id = `${key}:${role}`;
						const revision = `${id}:${number}`;
						if (
							!schedule ||
							!permitted(role, connection) ||
							(failures.get(id) ?? 0) > now() ||
							signal.aborted
						)
							continue;
						if (role !== "stewardship" && !evidence.review.complete) continue;
						const digest = createHash("sha256")
							.update(JSON.stringify(evidence.review))
							.digest("hex");
						if (role === "review" && completed.get(revision) === digest)
							continue;
						try {
							await schedule.run(structuredClone(evidence), signal);
							signal.throwIfAborted();
							if (completed.size >= 4096) completed.clear();
							if (role === "review") completed.set(revision, digest);
							failures.delete(id);
						} catch {
							failures.set(id, now() + schedule.intervalMs);
							failed(role, connection);
						}
					}
				}
				signal.throwIfAborted();
				for (const role of scheduled)
					cursors.set(`${key}:${role}`, pulls.length === 5 ? page + 1 : 1);
			}
			if (hints.get(key) === hint) hints.delete(key);
			for (const role of selected)
				due.set(
					`${key}:${role}`,
					now() + (options.schedules[role]?.intervalMs ?? 60000),
				);
		}
		try {
			await Promise.race([capture(), interrupted]);
			signal.throwIfAborted();
		} catch {
			failed("capture", connection);
		} finally {
			active.delete(key);
		}
	}
	return {
		pass,
		receive,
		queueEnabled: (connection: RelayConnection) =>
			!options.queueEnabled || options.queueEnabled(connection) === true,
		close: () => lifetime.abort(),
	};
}
