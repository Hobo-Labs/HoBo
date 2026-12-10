import { parseIsoInstant, parseScheduleId } from "@hobo/core";
import { expect, it, vi } from "vitest";
import { createRivetSchedulerActor } from "../src/scheduler-actor.js";
import { createRivetSchedulerClient } from "../src/scheduler-client.js";

const binding = createRivetSchedulerActor({
	actorName: "scheduler",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	maxSchedules: 4,
	maxInFlight: 2,
	authorize: () => true,
	verifyFire: () => true,
	onFire: () => {},
});
const noCron = async () => ({
	tag: "denied" as const,
	val: "unsupported" as const,
});
const id = parseScheduleId("nightly");
const nextFireAt = parseIsoInstant("2026-06-26T00:00:05.000Z");
it("captures the requested cadence before invoking the Rivet transport", async () => {
	const send = vi.fn(
		async ({
			scheduleId,
			everyMs,
		}: {
			scheduleId: string;
			everyMs: number;
		}) => ({
			tag: "ok" as const,
			val: {
				scheduleId: parseScheduleId(scheduleId),
				everyMs,
				nextFireAt,
				deduped: false,
			},
		}),
	);
	const client = createRivetSchedulerClient({
		binding,
		transport: { every: send, cron: noCron },
		maxInFlight: 1,
		timeoutMs: 50,
		verify: () => true,
	});
	const spec = { everyMs: 5000 };
	const pending = client.every(id, spec);
	spec.everyMs = 9000;
	expect(await pending).toMatchObject({ tag: "ok", val: { everyMs: 5000 } });
	expect(send).toHaveBeenCalledWith({ scheduleId: "nightly", everyMs: 5000 });
});
it("reports lost or inconsistent responses as unknown", async () => {
	const lost = createRivetSchedulerClient({
		binding,
		transport: {
			cron: noCron,
			async every() {
				throw new Error("lost response");
			},
		},
		maxInFlight: 1,
		timeoutMs: 50,
		verify: () => true,
	});
	expect(await lost.every(id, { everyMs: 5000 })).toEqual({
		tag: "unknown",
		val: id,
	});
	const mismatch = createRivetSchedulerClient({
		binding,
		transport: {
			cron: noCron,
			async every() {
				return {
					tag: "ok",
					val: { scheduleId: id, everyMs: 9000, nextFireAt, deduped: false },
				};
			},
		},
		maxInFlight: 1,
		timeoutMs: 50,
		verify: () => true,
	});
	expect(await mismatch.every(id, { everyMs: 5000 })).toEqual({
		tag: "unknown",
		val: id,
	});
});
it("holds capacity after a timeout until the transport finishes", async () => {
	vi.useFakeTimers();
	try {
		let release = () => {};
		const client = createRivetSchedulerClient({
			binding,
			transport: {
				cron: noCron,
				async every() {
					await new Promise<void>((resolve) => {
						release = resolve;
					});
					return { tag: "denied", val: "conflict" };
				},
			},
			maxInFlight: 1,
			timeoutMs: 10,
			verify: () => true,
		});
		const first = client.every(id, { everyMs: 5000 });
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(10);
		expect(await first).toEqual({ tag: "unknown", val: id });
		expect(await client.every(id, { everyMs: 5000 })).toEqual({
			tag: "denied",
			val: "unavailable",
		});
		release();
	} finally {
		vi.useRealTimers();
	}
});
it("denies unsupported timing without contacting the transport", async () => {
	const send = vi.fn(async () => ({ tag: "unknown" as const, val: id }));
	const client = createRivetSchedulerClient({
		binding,
		transport: { every: send, cron: noCron },
		maxInFlight: 1,
		timeoutMs: 50,
		verify: () => true,
	});
	expect(await client.every(id, { everyMs: 4999 })).toEqual({
		tag: "denied",
		val: "unsupported",
	});
	expect(await client.every(id, { everyMs: 5000, startAtMs: 1 })).toEqual({
		tag: "denied",
		val: "unsupported",
	});
	expect(send).not.toHaveBeenCalled();
});

it("denies asynchronous verification without dispatching", async () => {
	const send = vi.fn(async () => ({ tag: "unknown" as const, val: id }));
	const client = createRivetSchedulerClient({
		binding,
		transport: { every: send, cron: noCron },
		maxInFlight: 1,
		timeoutMs: 50,
		verify: vi.fn().mockRejectedValue(new Error("unavailable")),
	});
	expect(await client.every(id, { everyMs: 5000 })).toEqual({
		tag: "denied",
		val: "unavailable",
	});
	expect(send).not.toHaveBeenCalled();
});

it("forwards identified cron registrations and rejects inconsistent receipts", async () => {
	const send = vi.fn(
		async ({
			scheduleId,
			expression,
		}: {
			scheduleId: string;
			expression: string;
		}) => ({
			tag: "ok" as const,
			val: {
				scheduleId: parseScheduleId(scheduleId),
				expression,
				nextFireAt,
				deduped: false,
			},
		}),
	);
	const transport = {
		every: async () => ({ tag: "unknown" as const, val: id }),
		cron: send,
	};
	const client = createRivetSchedulerClient({
		binding,
		transport,
		maxInFlight: 1,
		timeoutMs: 50,
		verify: () => true,
	});
	if (!client.cron) throw new Error("missing cron capability");
	const spec = { expression: "0 3 * * *" };
	const pending = client.cron(id, spec);
	spec.expression = "0 4 * * *";
	expect(await pending).toMatchObject({
		tag: "ok",
		val: { expression: "0 3 * * *" },
	});
	expect(send).toHaveBeenCalledWith({
		scheduleId: id,
		expression: "0 3 * * *",
	});
	expect(await client.cron(id, { expression: "bad" })).toEqual({
		tag: "denied",
		val: "invalid-argument",
	});
	transport.cron = vi.fn(async () => ({
		tag: "ok" as const,
		val: {
			scheduleId: id,
			expression: "0 4 * * *",
			nextFireAt,
			deduped: false,
		},
	}));
	expect(await client.cron(id, { expression: "0 3 * * *" })).toEqual({
		tag: "denied",
		val: "unavailable",
	});
});

it("retains shared capacity after an uncertain cron timeout", async () => {
	vi.useFakeTimers();
	try {
		let release = () => {};
		const send = vi.fn(async () => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { tag: "denied" as const, val: "conflict" as const };
		});
		const client = createRivetSchedulerClient({
			binding,
			transport: {
				every: async () => ({ tag: "unknown", val: id }),
				cron: send,
			},
			maxInFlight: 1,
			timeoutMs: 10,
			verify: () => true,
		});
		if (!client.cron) throw new Error("missing cron capability");
		const first = client.cron(id, { expression: "0 3 * * *" });
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(10);
		expect(await first).toEqual({ tag: "unknown", val: id });
		expect(await client.every(id, { everyMs: 5000 })).toEqual({
			tag: "denied",
			val: "unavailable",
		});
		expect(send).toHaveBeenCalledTimes(1);
		release();
	} finally {
		vi.useRealTimers();
	}
});

it("reports inconsistent or lost cron responses as unknown", async () => {
	for (const cron of [
		async () => ({
			tag: "ok" as const,
			val: {
				scheduleId: id,
				expression: "0 4 * * *",
				nextFireAt,
				deduped: false,
			},
		}),
		async () => {
			throw new Error("response lost");
		},
	]) {
		const client = createRivetSchedulerClient({
			binding,
			transport: { every: async () => ({ tag: "unknown", val: id }), cron },
			maxInFlight: 1,
			timeoutMs: 50,
			verify: () => true,
		});
		if (!client.cron) throw new Error("missing cron capability");
		expect(await client.cron(id, { expression: "0 3 * * *" })).toEqual({
			tag: "unknown",
			val: id,
		});
	}
});
