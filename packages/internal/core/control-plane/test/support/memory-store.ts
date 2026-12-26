import {
	createEventEnvelope,
	type DurableEventStore,
	EVENTSTORE_LIMITS,
	type EventEnvelope,
	journalPage,
	OptimisticSequenceConflictError,
} from "@hobo/core";
import { positioned } from "./positioned.js";

export function memoryStore() {
	const log: EventEnvelope[] = [];
	const store: DurableEventStore = {
		async append(streamId, events, { expectedSeq, tenant, actor }) {
			const held = log.filter((event) => event.streamId === streamId);
			if (held.length !== expectedSeq)
				throw new OptimisticSequenceConflictError(
					streamId,
					expectedSeq,
					held.length,
				);
			const appended = events.map((event, index) =>
				createEventEnvelope({
					...event,
					tenant,
					actor,
					id: `event-${log.length + index + 1}`,
					streamId,
					seq: held.length + index + 1,
					ts: "2026-12-01T00:00:00.000Z",
				}),
			);
			log.push(...appended);
			return { streamId, appended, deduped: [] };
		},
		async *read(streamId, fromSeq = 1) {
			yield* log.filter(
				(event) => event.streamId === streamId && event.seq >= fromSeq,
			);
		},
		readAll: (page) =>
			journalPage(positioned(log), {
				...page,
				limit: page?.limit ?? EVENTSTORE_LIMITS.maxReadPage,
			}),
		async commit({ streamId, events, append }) {
			return {
				...(await store.append(streamId, [...events], append)),
				effects: [],
			};
		},
		subscribe: () => ({ unsubscribe() {} }),
		snapshot: async () => {
			throw new Error("no snapshots");
		},
	};
	return { store, log };
}
