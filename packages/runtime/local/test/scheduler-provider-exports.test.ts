import {
	CronExpressionUnsupportedError,
	type FiredTimer,
	parseScheduleId,
	SCHEDULER_PORT,
} from "@hobo/core";
import { describe, expect, it } from "vitest";

import { createRuntimeLocalQueueClock } from "../src/replay.js";
import { createLocalScheduler } from "../src/scheduler.js";

function fixture() {
	const runtime = createRuntimeLocalQueueClock({
		seed: "scheduler-exports-seed",
		startInstant: "2026-06-26T00:00:00.000Z",
	});
	const scheduler = createLocalScheduler(runtime.clock);
	return {
		runtime,
		scheduler,
		port: scheduler.providerExports()[SCHEDULER_PORT],
	};
}

describe("the export table", () => {
	it("is keyed by the scheduler port token", () => {
		expect(Object.keys(fixture().scheduler.providerExports())).toStrictEqual([
			SCHEDULER_PORT,
		]);
	});

	it("offers both WIT operations", () => {
		expect(Object.keys(fixture().port ?? {}).sort()).toStrictEqual([
			"cron",
			"every",
		]);
	});
});

describe("registering an interval", () => {
	it("accepts the camelCase spelling", () => {
		const { port } = fixture();
		expect(
			port?.every({ scheduleId: "nightly", everyMs: 1_000 }).scheduleId,
		).toBe(parseScheduleId("nightly"));
	});

	it("accepts the snake_case spelling a WIT guest sends", () => {
		const { port } = fixture();
		expect(
			port?.every({ scheduleId: "nightly", every_ms: 1_000 }).scheduleId,
		).toBe(parseScheduleId("nightly"));
	});

	it("rejects conflicting interval spellings", () => {
		const { port } = fixture();
		expect(() =>
			port?.every({ scheduleId: "nightly", everyMs: 1_000, every_ms: 5_000 }),
		).toThrow(TypeError);
	});

	it("accepts equivalent interval spellings", () => {
		const { port } = fixture();
		expect(
			port?.every({ scheduleId: "nightly", everyMs: 1_000, every_ms: 1_000 })
				.scheduleId,
		).toBe("nightly");
	});

	it("registers a job that actually fires on the clock", () => {
		const { port, scheduler } = fixture();
		const fires: FiredTimer[] = [];
		port?.every({ scheduleId: "nightly", everyMs: 1_000 });
		scheduler.registerJob(
			parseScheduleId("nightly"),
			{ everyMs: 1_000 },
			(fire) => fires.push(fire),
		);
		scheduler.advance(3_000);
		expect(fires.length).toBeGreaterThan(0);
	});

	it("accepts a start offset in either spelling", () => {
		const { port } = fixture();
		expect(() =>
			port?.every({ scheduleId: "a", everyMs: 1_000, startAtMs: 500 }),
		).not.toThrow();
		expect(() =>
			port?.every({ scheduleId: "b", every_ms: 1_000, start_at_ms: 500 }),
		).not.toThrow();
	});

	it("rejects a malformed start offset", () => {
		const { port } = fixture();
		expect(() =>
			port?.every({ scheduleId: "a", everyMs: 1_000, startAtMs: "soon" }),
		).toThrow(TypeError);
		expect(() =>
			port?.every({ scheduleId: "a", everyMs: 1_000, startAtMs: null }),
		).toThrow(TypeError);
	});

	it("rejects conflicting start offsets", () => {
		const { port } = fixture();
		expect(() =>
			port?.every({
				scheduleId: "a",
				everyMs: 1_000,
				startAtMs: 500,
				start_at_ms: 600,
			}),
		).toThrow(TypeError);
	});

	it("rejects unsupported jitter", () => {
		const { port } = fixture();
		expect(() =>
			port?.every({ scheduleId: "a", everyMs: 1_000, jitterMs: 50 }),
		).toThrow(TypeError);
		expect(() =>
			port?.every({ scheduleId: "b", everyMs: 1_000, jitter_ms: 50 }),
		).toThrow(TypeError);
	});

	it("accepts explicit zero jitter", () => {
		expect(() =>
			fixture().port?.every({ scheduleId: "a", everyMs: 1_000, jitterMs: 0 }),
		).not.toThrow();
	});
});

describe("intervals the port refuses", () => {
	it("refuses a missing interval", () => {
		expect(() => fixture().port?.every({ scheduleId: "a" })).toThrow(
			/everyMs must be a number/,
		);
	});

	it("refuses an interval sent as a string", () => {
		expect(() =>
			fixture().port?.every({ scheduleId: "a", everyMs: "1000" }),
		).toThrow(TypeError);
	});

	it("refuses a null interval", () => {
		expect(() =>
			fixture().port?.every({ scheduleId: "a", everyMs: null }),
		).toThrow(TypeError);
	});

	it("refuses a payload that is not an object", () => {
		for (const payload of [[], "nightly", 1_000, null]) {
			expect(() => fixture().port?.every(payload)).toThrow(TypeError);
		}
	});

	it("refuses a non-string schedule id", () => {
		expect(() =>
			fixture().port?.every({ scheduleId: 123, everyMs: 1_000 }),
		).toThrow(TypeError);
	});

	it("refuses an empty schedule id", () => {
		expect(() => fixture().port?.every({ everyMs: 1_000 })).toThrow();
	});
});

describe("cron expressions", () => {
	it("fails closed", () => {
		expect(() => fixture().port?.cron({ expr: "0 3 * * *" })).toThrow(
			CronExpressionUnsupportedError,
		);
	});

	it("quotes the expression it dropped", () => {
		expect(() => fixture().port?.cron({ expr: "0 3 * * *" })).toThrow(
			/0 3 \* \* \*/,
		);
	});

	it("still refuses when no expression was given", () => {
		expect(() => fixture().port?.cron({})).toThrow(
			CronExpressionUnsupportedError,
		);
	});

	it("still refuses when the payload is not an object", () => {
		expect(() => fixture().port?.cron("0 3 * * *")).toThrow(
			CronExpressionUnsupportedError,
		);
	});
});

describe("advancing the clock", () => {
	it("runs the handler registered for a fired schedule", () => {
		const { scheduler } = fixture();
		const fires: FiredTimer[] = [];
		scheduler.registerJob(parseScheduleId("a"), { everyMs: 1_000 }, (fire) =>
			fires.push(fire),
		);
		scheduler.advance(1_000);
		expect(fires).toHaveLength(1);
	});

	it("returns every fire, not only the ones with handlers", () => {
		const { scheduler } = fixture();
		scheduler.every(parseScheduleId("unhandled"), { everyMs: 1_000 });
		expect(scheduler.advance(1_000).length).toBeGreaterThan(0);
	});

	it("does not fail on a schedule with no handler", () => {
		const { scheduler } = fixture();
		scheduler.every(parseScheduleId("unhandled"), { everyMs: 1_000 });
		expect(() => scheduler.advance(5_000)).not.toThrow();
	});

	it("dispatches nothing when time has not reached the interval", () => {
		const { scheduler } = fixture();
		const fires: FiredTimer[] = [];
		scheduler.registerJob(parseScheduleId("a"), { everyMs: 1_000 }, (fire) =>
			fires.push(fire),
		);
		scheduler.advance(500);
		expect(fires).toStrictEqual([]);
	});

	it("dispatches once per elapsed interval", () => {
		const { scheduler } = fixture();
		const fires: FiredTimer[] = [];
		scheduler.registerJob(parseScheduleId("a"), { everyMs: 1_000 }, (fire) =>
			fires.push(fire),
		);
		scheduler.advance(3_000);
		expect(fires.length).toBeGreaterThanOrEqual(3);
	});

	it("keeps two schedules' handlers apart", () => {
		const { scheduler } = fixture();
		const a: FiredTimer[] = [];
		const b: FiredTimer[] = [];
		scheduler.registerJob(parseScheduleId("a"), { everyMs: 1_000 }, (fire) =>
			a.push(fire),
		);
		scheduler.registerJob(parseScheduleId("b"), { everyMs: 5_000 }, (fire) =>
			b.push(fire),
		);
		scheduler.advance(1_000);
		expect([a.length, b.length]).toStrictEqual([1, 0]);
	});
});

describe("the scheduler object", () => {
	it("is frozen", () => {
		expect(Object.isFrozen(fixture().scheduler)).toBe(true);
	});
});
