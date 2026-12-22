import { parseIdempotencyKey, parseQueueName } from "@hobo/core";
import type { CreateRuntimeLocalQueueClock } from "@hobo/testing-conformance";

export interface RedeliveryAfterCrashResult {
	effectCount: number;
	messageCompleted: boolean;
	messageId: string;
}

export async function runRedeliveryAfterCrash(
	createRuntime: CreateRuntimeLocalQueueClock,
): Promise<RedeliveryAfterCrashResult> {
	const effectLedger = new Set<string>();
	const recordEffect = (idempotencyKey: string) => {
		effectLedger.add(idempotencyKey);
	};

	const runtime = createRuntime({ seed: "redelivery-crash" });
	const queue = parseQueueName("jobs");
	const key = parseIdempotencyKey("job-crash-1");
	const enqueued = await runtime.queue.enqueue(
		queue,
		{ task: "charge" },
		{ idempotencyKey: key },
	);

	let snapshot: ReturnType<typeof runtime.snapshot> = null;
	await runtime.queue.handle(
		queue,
		async (message) => {
			recordEffect(message.idempotencyKey);
			snapshot = runtime.snapshot();
		},
		{ visibilityTimeoutMs: 10 },
	);
	if (snapshot === null) throw new Error("handler never reached crash window");
	const restored = createRuntime({ snapshot });
	restored.clock.advance(10);
	const redelivery = await restored.queue.handle(queue, async (message) => {
		recordEffect(message.idempotencyKey);
	});

	return {
		effectCount: effectLedger.size,
		messageCompleted: redelivery.handled.includes(enqueued.messageId),
		messageId: enqueued.messageId,
	};
}
