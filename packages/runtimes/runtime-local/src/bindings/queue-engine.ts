import { capability, type Queue } from "@hobo/core";
import type { LocalBindingEngine } from "./membrane.js";
import type { QueueOperation } from "./parse-request.js";

/**
 * `.allow()` verbs a queue client operation needs (bindles `queue` row:
 * `enqueue | dequeue`). Only those two verbs are grantable; every other
 * operation is a documented sub-operation derived from one of them:
 * `signal` is an enqueue addressed to an actor key; `handle`, `complete` and
 * `release` act on a leased message, which only a `dequeue` grant yields.
 */
export const QUEUE_OPERATION_GRANTS: Readonly<
	Record<QueueOperation, readonly string[]>
> = Object.freeze({
	complete: ["dequeue"],
	dequeue: ["dequeue"],
	enqueue: ["enqueue"],
	handle: ["dequeue"],
	release: ["dequeue"],
	signal: ["enqueue"],
});

/**
 * Local queue engine: the in-memory at-least-once queue's client surface.
 * The `Queue` port is name-addressed, so the resolved binding selects this
 * engine rather than scoping it; `simulateRedelivery` is never exposed.
 */
export function createLocalQueueEngine(queue: Queue): LocalBindingEngine {
	return {
		capabilityProfileRef: capability.queue.atLeastOnce,
		grants: QUEUE_OPERATION_GRANTS,
		create: () => ({
			complete: queue.complete.bind(queue),
			dequeue: queue.dequeue.bind(queue),
			enqueue: queue.enqueue.bind(queue),
			handle: queue.handle.bind(queue),
			release: queue.release.bind(queue),
			signal: queue.signal.bind(queue),
		}),
	};
}
