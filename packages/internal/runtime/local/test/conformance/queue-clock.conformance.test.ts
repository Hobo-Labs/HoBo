import { parseRunId, parseScheduleId } from "@hobo/core";
import { runQueueClockConformance } from "@hobo/testing-conformance";
import { describe, expect, it } from "vitest";
import {
	createRuntimeLocalQueueClock,
	replayClockTrace,
} from "../../src/index.js";
import { runRedeliveryAfterCrash } from "./redelivery-after-crash.js";
import {
	assertMutatedFireFactRejects,
	assertSeedMismatchRejects,
	runTimeTravelReplay,
} from "./time-travel-replay.js";

describe("@hobo/runtime-local Queue + Clock conformance", () => {
	it("reports pass for every runtime-local assertion", async () => {
		const report = await runQueueClockConformance(
			createRuntimeLocalQueueClock,
			{
				replayClockTrace,
			},
		);

		expect(report).toEqual({
			contract: "hobo.queue-clock-runtime-port/v1",
			backend: "runtime-local",
			assertions: {
				queueIdempotencyKeyDedup: "pass",
				atLeastOnceRetry: "pass",
				redeliveryDedup: "pass",
				durableTimerRestart: "pass",
				durableCronRestart: "pass",
				seededClockReplay: "pass",
			},
		});
	});

	it("redelivery-after-crash fixture keeps effect count at 1 across snapshot restore", async () => {
		const result = await runRedeliveryAfterCrash(createRuntimeLocalQueueClock);

		expect(result.effectCount).toBe(1);
		expect(result.messageCompleted).toBe(true);
	});

	it("time-travel-replay fixture reproduces live fire order and facts", () => {
		const result = runTimeTravelReplay(
			createRuntimeLocalQueueClock,
			replayClockTrace,
		);

		expect(result.liveFires.length).toBeGreaterThanOrEqual(2);
		expect(result.replayFireOrder.length).toBeGreaterThanOrEqual(2);
		expect(result.replayMatchesLive).toBe(true);
	});

	it("time-travel-replay fixture rejects seed mismatch", () => {
		const runtime = createRuntimeLocalQueueClock({
			seed: "time-travel-seed",
			startInstant: "2026-06-26T00:00:00.000Z",
		});
		runtime.clock.sleep(parseRunId("run:one"), 10, {
			idempotencyKey: "sleep-one",
		});
		runtime.clock.advance(10);

		expect(
			assertSeedMismatchRejects(runtime.clock.trace(), replayClockTrace),
		).toBe(true);
	});

	it("time-travel-replay fixture rejects mutated fire timestamps", () => {
		const runtime = createRuntimeLocalQueueClock({
			seed: "time-travel-seed",
			startInstant: "2026-06-26T00:00:00.000Z",
		});
		runtime.clock.sleep(parseRunId("run:one"), 10, {
			idempotencyKey: "sleep-one",
		});
		runtime.clock.advance(10);

		expect(
			assertMutatedFireFactRejects(runtime.clock.trace(), replayClockTrace),
		).toBe(true);
	});
});

it("matches uninterrupted clock state across every restart and tied deadline", () => {
	const options = { seed: "seeded", startInstant: "2026-06-26T00:00:00.000Z" };
	const live = createRuntimeLocalQueueClock(options);
	let restored = createRuntimeLocalQueueClock(options);
	for (const { clock } of [live, restored]) {
		clock.sleep(parseRunId("slow"), 30, { idempotencyKey: "slow" });
		clock.sleep(parseRunId("fast"), 10, { idempotencyKey: "fast" });
		clock.cron(parseScheduleId("pulse"), { everyMs: 15 });
	}
	for (const delta of [9, 1, 0, 5, 15]) {
		restored = createRuntimeLocalQueueClock({ snapshot: restored.snapshot() });
		expect(restored.snapshot()).toStrictEqual(live.snapshot());
		expect(restored.clock.advance(delta)).toStrictEqual(
			live.clock.advance(delta),
		);
		expect(restored.snapshot()).toStrictEqual(live.snapshot());
	}
	expect(
		replayClockTrace(restored.clock.trace(), { seed: options.seed }),
	).toMatchObject({
		seed: options.seed,
		finalNow: "2026-06-26T00:00:00.030Z",
		fireOrder: [
			"timer:timer-2",
			"cron:pulse:1",
			"cron:pulse:2",
			"timer:timer-1",
		],
	});
});
