import { isDeepStrictEqual } from "node:util";

import {
	type ClockReplayResult,
	type ClockTraceEntry,
	createClockReplayResult,
	NondeterministicClockError,
	parseRunId,
	parseScheduleId,
} from "@hobo/core";

import { createLocalClock } from "./clock.js";
import { createLocalQueue } from "./queue.js";
import {
	cloneStore,
	formatInstant,
	normalizeStore,
	type RuntimeLocalQueueClockOptions,
	snapshotStore,
} from "./queue-clock-store.js";

export function createRuntimeLocalQueueClock(
	options: RuntimeLocalQueueClockOptions = {},
) {
	const store = normalizeStore(options);

	return Object.freeze({
		queue: createLocalQueue(store),
		clock: createLocalClock(store),
		snapshot() {
			return snapshotStore(store);
		},
	});
}

export type RuntimeLocalQueueClock = ReturnType<
	typeof createRuntimeLocalQueueClock
>;

export function replayClockTrace(
	trace: readonly ClockTraceEntry[],
	options: { seed?: string } = {},
): ClockReplayResult {
	const entries = cloneRequiredArray(trace, "trace").filter(
		(entry) => !entry.type.startsWith("queue."),
	);
	const started = entries[0];

	if (started?.type !== "clock.started") {
		throw new NondeterministicClockError("trace is missing clock.started");
	}
	if (options.seed !== undefined && options.seed !== started.seed) {
		throw new NondeterministicClockError(
			`seed mismatch: expected ${started.seed}, got ${options.seed}`,
		);
	}

	const replay = createRuntimeLocalQueueClock({
		seed: started.seed,
		startInstant: formatInstant(started.atMs),
	});
	const fireOrder: string[] = [];

	for (const entry of entries) {
		if (entry.type === "timer.scheduled") {
			replay.clock.sleep(parseRunId(entry.runId), entry.delayMs, {
				idempotencyKey: entry.idempotencyKey,
				...(entry.label !== undefined ? { label: entry.label } : undefined),
			});
		} else if (entry.type === "cron.scheduled") {
			replay.clock.cron(parseScheduleId(entry.scheduleId), {
				everyMs: entry.everyMs,
				startAtMs: entry.startAtMs,
			});
		} else if (entry.type === "clock.advanced") {
			for (const fire of replay.clock.advance(entry.deltaMs)) {
				fireOrder.push(fire.fireId);
			}
		}
	}

	const actual = replay.clock.trace();
	for (
		let index = 0;
		index < Math.max(entries.length, actual.length);
		index++
	) {
		if (!isDeepStrictEqual(entries[index], actual[index])) {
			throw new NondeterministicClockError(
				`replay diverged from live trace at entry ${index}`,
			);
		}
	}

	return createClockReplayResult({
		seed: started.seed,
		fire_order: fireOrder,
		final_now: replay.clock.now(),
	});
}

function cloneRequiredArray<T>(value: readonly T[], fieldName: string): T[] {
	if (!Array.isArray(value)) {
		throw new TypeError(`${fieldName} must be an array`);
	}
	return cloneStore([...value]);
}
