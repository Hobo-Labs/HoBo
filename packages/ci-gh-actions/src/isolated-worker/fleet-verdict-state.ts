/** The box relay holds sampled capacity decisions and remembers recent runner pickups when issuing routing slips. */
import {
	FLEET_VERDICT_UNACCOUNTED_WINDOW_MS,
	type FleetJobOnRunner,
} from "./fleet-verdict-evaluator.js";
import type { FleetJobsSeen } from "./github-job-poller.js";

export const FLEET_VERDICT_ENTER_MS = 60_000;
export const FLEET_VERDICT_EXIT_MS = 30_000;

/**
 * Per label, whether the box relay holds it blocked. A label flips only once
 * every sample over the hold disagrees with what is held: one dip or one
 * spike does not change the routing slip.
 */
export function createFleetVerdictHolds(options: {
	labels: readonly string[];
	enterMs: number;
	exitMs: number;
}) {
	const held = new Set<string>();
	/** Per label, since when every sample has disagreed with what is held. */
	const disagreeingSince = new Map<string, number>();
	return {
		/** Takes one sample; true when a label flipped. */
		observe(nowMs: number, sampled: ReadonlySet<string>): boolean {
			let changed = false;
			for (const label of options.labels) {
				const blocked = held.has(label);
				if (sampled.has(label) === blocked) {
					disagreeingSince.delete(label);
					continue;
				}
				const since = disagreeingSince.get(label) ?? nowMs;
				disagreeingSince.set(label, since);
				if (nowMs - since < (blocked ? options.exitMs : options.enterMs))
					continue;
				if (blocked) held.delete(label);
				else held.add(label);
				disagreeingSince.delete(label);
				changed = true;
			}
			return changed;
		},
		blocked(): ReadonlySet<string> {
			return new Set(options.labels.filter((label) => held.has(label)));
		},
	};
}

/** Jobs runners took on fleet labels, remembered for the unaccounted-runner window. */
export function createFleetPickupMemory(
	windowMs = FLEET_VERDICT_UNACCOUNTED_WINDOW_MS,
) {
	const seen = new Map<string, FleetJobOnRunner>();
	return {
		remember(poll: FleetJobsSeen): void {
			const pollMs = Date.parse(poll.completedAt);
			for (const job of poll.inProgress) {
				const key = `${job.label}\n${job.runnerName}`;
				const startedMs =
					job.startedAt === undefined ? Number.NaN : Date.parse(job.startedAt);
				const startedAtMs = Number.isFinite(startedMs) ? startedMs : pollMs;
				const known = seen.get(key);
				if (known && known.startedAtMs >= startedAtMs) continue;
				seen.set(key, {
					label: job.label,
					runnerName: job.runnerName,
					startedAtMs,
				});
			}
		},
		list(nowMs: number): readonly FleetJobOnRunner[] {
			for (const [key, job] of seen)
				if (nowMs - job.startedAtMs > windowMs) seen.delete(key);
			return [...seen.values()];
		},
	};
}
