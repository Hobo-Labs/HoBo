import {
	createEventEnvelope,
	type DurableEventStore,
	type EventEnvelope,
	OptimisticSequenceConflictError,
	parseEventPosition,
} from "@hobo/core";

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
		async *readAll() {
			yield* log.map((event, index) => ({
				event,
				position: parseEventPosition(BigInt(index + 1)),
			}));
		},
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
