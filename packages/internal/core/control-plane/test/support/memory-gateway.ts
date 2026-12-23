import { parseManifest } from "@hobo/bindles";
import {
	createEventEnvelope,
	type EventEnvelope,
	type EventStore,
	OptimisticSequenceConflictError,
} from "@hobo/core";
import type { PlannerRegistry } from "../../src/registry/catalog.js";

export function memoryStore() {
	const log: EventEnvelope[] = [];
	const store: EventStore = {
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
		subscribe: () => ({ unsubscribe() {} }),
		snapshot: async () => {
			throw new Error("no snapshots");
		},
	};
	return { store, log };
}

export const registry: PlannerRegistry = {
	catalogHash: "sha256:test",
	providers: () => ["self"],
	definitions: () => [
		{
			port: "kv",
			id: "kv",
			providerId: "self",
			features: [],
			regions: ["eu"],
			specificity: 1,
			priority: 1,
			cost: {
				sku: "local",
				marginalPrice: "0",
				unit: "hour",
				pricingStatus: "verified-zero",
			},
			satisfies: (request) =>
				request.port === "kv" ? { kind: "full" } : { kind: "none" },
		},
	],
};

export function bindle(port: string, names: readonly string[] = ["sessions"]) {
	return parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources: Object.fromEntries(
			names.map((name) => [name, { type: "data.v1", port }]),
		),
	});
}
