import {
	type ClockTraceEntry,
	parseIdempotencyKey,
	parseIsoInstant,
	parseLeaseId,
	parseMessageId,
	parseQueueName,
} from "@hobo/core";
import { describe, expect, it } from "vitest";
import pact from "../contracts/pacts/queue-clock-port.pact.json" with {
	type: "json",
};
import {
	createRuntimeLocalQueueClock,
	replayClockTrace,
} from "../src/replay.js";

type RecordedBody = (typeof pact.interactions)[number]["request"]["body"];

const jobs = parseQueueName("jobs");

function present<T>(value: T | undefined, field: string): T {
	if (value === undefined) throw new Error(`the pact records no ${field}`);
	return value;
}

const PROVIDER = new Map<string, (body: RecordedBody) => Promise<object>>([
	[
		"POST /queue/jobs/enqueue",
		async ({ body, idempotencyKey }) => {
			const { queue } = createRuntimeLocalQueueClock();
			const key = parseIdempotencyKey(
				present(idempotencyKey, "idempotencyKey"),
			);
			const first = await queue.enqueue(jobs, body, { idempotencyKey: key });
			const retry = await queue.enqueue(jobs, body, { idempotencyKey: key });
			expect(retry).toMatchObject({
				messageId: first.messageId,
				deduped: true,
			});
			return first;
		},
	],
	[
		"POST /queue/messages/msg-1/complete",
		async ({ leaseId }) => {
			const { queue } = createRuntimeLocalQueueClock();
			await queue.enqueue(jobs, null, {
				idempotencyKey: parseIdempotencyKey("job-1"),
			});
			expect(queue.dequeue(jobs)[0]?.messageId).toBe("msg-1");
			await queue.complete(
				parseMessageId("msg-1"),
				parseLeaseId(present(leaseId, "leaseId")),
			);
			return { code: "completed" };
		},
	],
	[
		"POST /clock/replay",
		async ({ seed, trace }) =>
			replayClockTrace(
				present(trace, "trace").map(
					({ at, ...entry }): ClockTraceEntry => ({
						...entry,
						type: "clock.started",
						at: parseIsoInstant(at),
					}),
				),
				{ seed: present(seed, "seed") },
			),
	],
]);

async function answer(call: () => Promise<object>): Promise<object> {
	try {
		return await call();
	} catch (error) {
		if (error instanceof Error) return error;
		throw error;
	}
}

describe("queue-clock-port pact against runtime-local Queue and Clock", () => {
	it.each(pact.interactions)("$description", async ({ request, response }) => {
		const route = `${request.method} ${request.path}`;
		const provider = present(PROVIDER.get(route), `handler for ${route}`);
		expect(await answer(() => provider(request.body))).toMatchObject(
			response.body,
		);
	});
});
