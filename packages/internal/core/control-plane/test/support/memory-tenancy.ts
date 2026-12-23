import {
	createEventEnvelope,
	type DurableEventStore,
	type EventEnvelope,
	OptimisticSequenceConflictError,
	parseEventPosition,
} from "@hobo/core";
import type {
	TenantClosure,
	TenantKeyMaterial,
	TenantKeyScope,
	TenantKeyStore,
	TenantKeyTombstone,
} from "../../src/tenant-lifecycle/index.js";

export function memoryJournal() {
	let log: EventEnvelope[] = [];
	let issued = 0;
	const append: DurableEventStore["append"] = async (
		streamId,
		events,
		{ expectedSeq, fenceToken: _fence, ...scope },
	) => {
		const held = log.filter((event) => event.streamId === streamId);
		const appended: EventEnvelope[] = [];
		const deduped: EventEnvelope[] = [];
		for (const event of events) {
			const key = event.meta?.idempotencyKey;
			const prior = held.find(
				({ meta }) => key !== undefined && meta?.idempotencyKey === key,
			);
			if (prior) {
				deduped.push(prior);
				continue;
			}
			if (expectedSeq !== held.length)
				throw new OptimisticSequenceConflictError(
					streamId,
					expectedSeq,
					held.length,
				);
			appended.push(
				createEventEnvelope({
					...scope,
					...event,
					id: `event-${++issued}`,
					streamId,
					seq: held.length + appended.length + 1,
					ts: "2026-12-01T00:00:00.000Z",
				}),
			);
		}
		log.push(...appended);
		return { streamId, appended, deduped };
	};
	const journal: DurableEventStore = {
		append,
		commit: async ({ streamId, events, append: scope }) => ({
			...(await append(streamId, [...events], scope)),
			effects: [],
		}),
		async *read(streamId, fromSeq = 1) {
			yield* log.filter(
				(event) => event.streamId === streamId && event.seq >= fromSeq,
			);
		},
		async *readAll({ after = 0n, filter, tenant, limit = 3 } = {}) {
			const page = log
				.map((event, index) => ({
					event,
					position: parseEventPosition(index + 1),
				}))
				.filter(
					({ event, position }) =>
						position > after &&
						(tenant === undefined || event.tenant === tenant) &&
						(filter?.type === undefined || event.type === filter.type),
				);
			yield* page.slice(0, limit);
		},
		subscribe: () => ({ unsubscribe() {} }),
		snapshot: async () => {
			throw new Error("the sealed store must not snapshot");
		},
	};
	return {
		journal,
		bytes: () => JSON.stringify(log),
		backup: () => [...log],
		restore: (backup: readonly EventEnvelope[]) => {
			log = [...backup];
		},
	};
}

export function memoryKeys() {
	const slot = ({ tenant, subject }: TenantKeyScope) =>
		JSON.stringify([tenant, subject ?? null]);
	let live = new Map<string, TenantKeyMaterial>();
	let shredded = new Map<string, TenantKeyTombstone>();
	let closed = new Map<string, TenantClosure>();
	const find: TenantKeyStore["find"] = async (scope) => {
		const tombstone =
			shredded.get(slot({ tenant: scope.tenant })) ?? shredded.get(slot(scope));
		if (tombstone) return { state: "shredded", tombstone };
		const held = live.get(slot(scope));
		return held && { state: "live", ...held };
	};
	const keys: TenantKeyStore = {
		closure: async (tenant) => closed.get(tenant),
		close: async (closure) => {
			const held = closed.get(closure.tenant) ?? closure;
			closed.set(closure.tenant, held);
			return held;
		},
		async *closures() {
			yield* closed.values();
		},
		find,
		mint: async (scope, material) => {
			const held = await find(scope);
			if (held) return held;
			live.set(slot(scope), material);
			return { state: "live", ...material };
		},
		shred: async (tombstone) => {
			const held = shredded.get(slot(tombstone)) ?? tombstone;
			shredded.set(slot(tombstone), held);
			live.delete(slot(tombstone));
			return held;
		},
		async *tombstones() {
			yield* shredded.values();
		},
	};
	return {
		keys,
		backup: () => [new Map(live), new Map(shredded), new Map(closed)] as const,
		restore: ([l, s, c]: readonly [
			typeof live,
			typeof shredded,
			typeof closed,
		]) => {
			[live, shredded, closed] = [new Map(l), new Map(s), new Map(c)];
		},
	};
}
