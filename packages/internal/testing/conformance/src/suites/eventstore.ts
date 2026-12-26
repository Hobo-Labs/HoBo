import {
	type AppendOptions,
	type DurableEventStore,
	EVENTSTORE_LIMITS,
	type EventEnvelope,
	type EventInput,
	type EventStore,
	type FoldHandlers,
	type PositionedEvent,
	readJournal,
} from "@hobo/core";
import { isJsonObject, type JsonValue } from "../json.js";

export const CAMP_EVENTSTORE_RUNTIME_PORT_CONTRACT_VERSION =
	"hobo.camp-eventstore-runtime-port/v1";

export type EventStoreConformanceAssertion =
	| "seqConditionalAppend"
	| "idempotencyKeyDedup"
	| "idempotencyCollisionScopedPerStream"
	| "poisonEventQuarantine"
	| "orderedReplayAfterReopen"
	| "dedupSurvivesReopen"
	| "replayEqualsLive"
	| "crashMidAppendAtomicity"
	| "pagedReadAll";

export type AssertionStatus = "pass" | "fail";

export interface EventStoreConformanceReport {
	readonly contract: typeof CAMP_EVENTSTORE_RUNTIME_PORT_CONTRACT_VERSION;
	readonly backend: string;
	readonly assertions: Readonly<
		Record<EventStoreConformanceAssertion, AssertionStatus>
	>;
}

export interface RuntimeLocalEventStoreFactoryOptions {
	dataDir?: string;
	clock?: { now(): string; advance?(ms: number): string };
}

export interface RuntimeLocalEventStoreLike
	extends EventStore,
		Pick<DurableEventStore, "readAll"> {
	close(): void;
	fold<S>(
		streamId: string,
		opts: { initialState: S; handlers: FoldHandlers<S> },
	): Promise<{
		streamId: string;
		seq: number;
		state: S;
		quarantined: JsonValue[];
	}>;
}

export type CreateRuntimeLocalEventStore = (
	options?: RuntimeLocalEventStoreFactoryOptions,
) => RuntimeLocalEventStoreLike;

export async function runEventStoreConformance(
	createStore: CreateRuntimeLocalEventStore,
	options: {
		backend?: string;
		dataDirFactory?: () => string;
		removeDataDir?: (dir: string) => void;
		crashProbe?: (
			createStore: CreateRuntimeLocalEventStore,
			dataDir: string,
		) => Promise<boolean>;
	} = {},
): Promise<EventStoreConformanceReport> {
	if (!(createStore instanceof Function)) {
		throw new TypeError("createStore must be a function");
	}

	const backend = options.backend ?? "runtime-local";
	const assertions = {
		seqConditionalAppend: (await provesSeqConditionalAppend(createStore))
			? "pass"
			: "fail",
		idempotencyKeyDedup: (await provesIdempotencyKeyDedup(createStore))
			? "pass"
			: "fail",
		poisonEventQuarantine: (await provesPoisonEventQuarantine(createStore))
			? "pass"
			: "fail",
		idempotencyCollisionScopedPerStream: (await provesIdempotencyCollisionScope(
			createStore,
		))
			? "pass"
			: "fail",
		orderedReplayAfterReopen: (await provesOrderedReplayAfterReopen(
			createStore,
			options,
		))
			? "pass"
			: "fail",
		dedupSurvivesReopen: (await provesDedupSurvivesReopen(createStore, options))
			? "pass"
			: "fail",
		replayEqualsLive: (await provesReplayEqualsLive(createStore))
			? "pass"
			: "fail",
		crashMidAppendAtomicity: options.crashProbe
			? (await provesCrashMidAppendAtomicity(createStore, options))
				? "pass"
				: "fail"
			: "fail",
		pagedReadAll: (await provesPagedReadAll(createStore)) ? "pass" : "fail",
	} as const;

	return Object.freeze({
		contract: CAMP_EVENTSTORE_RUNTIME_PORT_CONTRACT_VERSION,
		backend,
		assertions: Object.freeze(assertions),
	});
}

async function provesSeqConditionalAppend(
	createStore: CreateRuntimeLocalEventStore,
): Promise<boolean> {
	const store = createStore();
	try {
		await store.append(
			"conformance:seq",
			[{ type: "seq.Started", data: {} }],
			conformanceOptions(0),
		);
		try {
			await store.append(
				"conformance:seq",
				[{ type: "seq.Raced", data: {} }],
				conformanceOptions(0),
			);
			return false;
		} catch {
			const events = await collect(store, "conformance:seq");
			return events.length === 1;
		}
	} finally {
		store.close();
	}
}

async function provesIdempotencyKeyDedup(
	createStore: CreateRuntimeLocalEventStore,
): Promise<boolean> {
	const store = createStore();
	try {
		const event: EventInput = {
			type: "payment.Captured",
			data: { amount: 10 },
			meta: { idempotencyKey: "capture-1" },
		};
		await store.append("conformance:dedup", [event], conformanceOptions(0));
		const retry = await store.append(
			"conformance:dedup",
			[event],
			conformanceOptions(0),
		);
		const events = await collect(store, "conformance:dedup");
		return (
			retry.appended.length === 0 &&
			retry.deduped.length === 1 &&
			events.length === 1
		);
	} finally {
		store.close();
	}
}

async function provesPoisonEventQuarantine(
	createStore: CreateRuntimeLocalEventStore,
): Promise<boolean> {
	const store = createStore();
	try {
		await store.append(
			"conformance:poison",
			[
				{ type: "ticket.Opened", data: {} },
				{ type: "ticket.Commented", data: {} },
			],
			conformanceOptions(0),
		);
		const folded = await store.fold("conformance:poison", {
			initialState: { comments: 0 },
			handlers: {
				"ticket.Opened": () => {
					throw new Error("missing title");
				},
				"ticket.Commented": (state) => ({ comments: state.comments + 1 }),
			},
		});
		const events = await collect(store, "conformance:poison");
		return (
			folded.state.comments === 1 &&
			folded.quarantined.length === 1 &&
			events.length === 3
		);
	} finally {
		store.close();
	}
}

async function provesIdempotencyCollisionScope(
	createStore: CreateRuntimeLocalEventStore,
): Promise<boolean> {
	const store = createStore();
	try {
		const event: EventInput = {
			type: "email.Sent",
			data: { to: "user@example.test" },
			meta: { idempotencyKey: "send-1" },
		};
		await store.append("conformance:stream-a", [event], conformanceOptions(0));
		await store.append("conformance:stream-b", [event], conformanceOptions(0));
		return (
			(await collect(store, "conformance:stream-a")).length === 1 &&
			(await collect(store, "conformance:stream-b")).length === 1
		);
	} finally {
		store.close();
	}
}

async function provesOrderedReplayAfterReopen(
	createStore: CreateRuntimeLocalEventStore,
	options: {
		dataDirFactory?: () => string;
		removeDataDir?: (dir: string) => void;
	},
): Promise<boolean> {
	const dataDir =
		options.dataDirFactory?.() ?? `conformance-reopen-${Date.now()}`;
	const remove = options.removeDataDir ?? (() => undefined);
	try {
		const first = createStore({ dataDir });
		await first.append(
			"conformance:stream-1",
			[{ type: "order.Created", data: { n: 1 } }],
			conformanceOptions(0),
		);
		await first.append(
			"conformance:stream-2",
			[{ type: "order.Created", data: { n: 2 } }],
			conformanceOptions(0),
		);
		first.close();

		const reopened = createStore({ dataDir });
		try {
			const stream1 = await collect(reopened, "conformance:stream-1");
			const stream2 = await collect(reopened, "conformance:stream-2");
			return (
				isContiguous(stream1) &&
				isContiguous(stream2) &&
				isJsonObject(stream1[0]?.data) &&
				stream1[0]?.data !== null &&
				(stream1[0].data as { n?: number }).n === 1 &&
				isJsonObject(stream2[0]?.data) &&
				stream2[0]?.data !== null &&
				(stream2[0].data as { n?: number }).n === 2
			);
		} finally {
			reopened.close();
		}
	} finally {
		remove(dataDir);
	}
}

async function provesDedupSurvivesReopen(
	createStore: CreateRuntimeLocalEventStore,
	options: {
		dataDirFactory?: () => string;
		removeDataDir?: (dir: string) => void;
	},
): Promise<boolean> {
	const dataDir =
		options.dataDirFactory?.() ?? `conformance-dedup-${Date.now()}`;
	const remove = options.removeDataDir ?? (() => undefined);
	try {
		const event: EventInput = {
			type: "payment.Captured",
			data: { amount: 42 },
			meta: { idempotencyKey: "persisted-key" },
		};
		const first = createStore({ dataDir });
		await first.append("conformance:persist", [event], conformanceOptions(0));
		first.close();

		const reopened = createStore({ dataDir });
		try {
			const retry = await reopened.append(
				"conformance:persist",
				[event],
				conformanceOptions(0),
			);
			return retry.appended.length === 0 && retry.deduped.length === 1;
		} finally {
			reopened.close();
		}
	} finally {
		remove(dataDir);
	}
}

async function provesReplayEqualsLive(
	createStore: CreateRuntimeLocalEventStore,
): Promise<boolean> {
	const store = createStore();
	try {
		await store.append(
			"conformance:fold",
			[
				{ type: "cart.ItemAdded", data: { sku: "a" } },
				{ type: "cart.ItemAdded", data: { sku: "b" } },
			],
			conformanceOptions(0),
		);
		const live = await store.fold("conformance:fold", {
			initialState: { items: [] as string[] },
			handlers: {
				"cart.ItemAdded": (state, event) => ({
					items: [
						...state.items,
						String((event.data as { sku?: string }).sku ?? ""),
					],
				}),
			},
		});
		const replay = await store.fold("conformance:fold", {
			initialState: { items: [] as string[] },
			handlers: {
				"cart.ItemAdded": (state, event) => ({
					items: [
						...state.items,
						String((event.data as { sku?: string }).sku ?? ""),
					],
				}),
			},
		});
		return (
			JSON.stringify(live.state) === JSON.stringify(replay.state) &&
			live.seq === replay.seq
		);
	} finally {
		store.close();
	}
}

async function provesCrashMidAppendAtomicity(
	createStore: CreateRuntimeLocalEventStore,
	options: {
		dataDirFactory?: () => string;
		removeDataDir?: (dir: string) => void;
		crashProbe?: (
			createStore: CreateRuntimeLocalEventStore,
			dataDir: string,
		) => Promise<boolean>;
	},
): Promise<boolean> {
	if (!options.crashProbe || !options.dataDirFactory) {
		return false;
	}
	const dataDir = options.dataDirFactory();
	const remove = options.removeDataDir ?? (() => undefined);
	try {
		return await options.crashProbe(createStore, dataDir);
	} finally {
		remove(dataDir);
	}
}

const PAGED_BATCHES = 5;
const PAGED_BATCH_EVENTS = 250;

export async function provesPagedReadAll(
	createStore: () => Pick<
		RuntimeLocalEventStoreLike,
		"append" | "readAll" | "close"
	>,
): Promise<boolean> {
	const store = createStore();
	const streamId = "conformance:paged";
	const kept = { type: "page.Kept" };
	const wanted: number[] = [];
	try {
		for (let batch = 0; batch < PAGED_BATCHES; batch += 1) {
			const first = batch * PAGED_BATCH_EVENTS;
			const events = Array.from({ length: PAGED_BATCH_EVENTS }, (_, index) => {
				const type = index === 0 ? "page.Skipped" : kept.type;
				if (type === kept.type) wanted.push(first + index);
				return { type, data: { n: first + index } };
			});
			await store.append(streamId, events, conformanceOptions(first));
			await store.append(
				"conformance:paged-neighbour",
				[{ type: kept.type, data: { n: -1 } }],
				{ ...conformanceOptions(batch), tenant: "conformance-neighbour" },
			);
		}
		const limit = EVENTSTORE_LIMITS.maxReadPage;
		const byTenant = { filter: kept, tenant: "conformance-tenant" };
		const byStream = { filter: { ...kept, streamId } };
		const all = await gather(readJournal(store, byTenant));
		const resumeAt = 100;
		const after = all[resumeAt - 1]?.position;
		return (
			sameNumbers(all, wanted) &&
			sameNumbers(await gather(readJournal(store, byStream)), wanted) &&
			sameNumbers(
				await gather(readJournal(store, { ...byTenant, after })),
				wanted.slice(resumeAt),
			) &&
			sameNumbers(
				await gather(store.readAll({ ...byTenant, limit })),
				wanted.slice(0, limit),
			) &&
			(await refuses(() => gather(store.readAll({ limit: limit + 1 }))))
		);
	} finally {
		store.close();
	}
}

async function gather(
	items: AsyncIterable<PositionedEvent>,
): Promise<PositionedEvent[]> {
	const gathered: PositionedEvent[] = [];
	for await (const item of items) gathered.push(item);
	return gathered;
}

function sameNumbers(
	items: readonly PositionedEvent[],
	wanted: readonly number[],
): boolean {
	return (
		items.length === wanted.length &&
		items.every(
			({ event: { data } }, index) =>
				isJsonObject(data) && data.n === wanted[index],
		)
	);
}

async function refuses(
	read: () => Promise<PositionedEvent[]>,
): Promise<boolean> {
	try {
		await read();
		return false;
	} catch {
		return true;
	}
}

async function collect(
	store: EventStore,
	streamId: string,
): Promise<EventEnvelope[]> {
	const events: EventEnvelope[] = [];
	for await (const event of store.read(streamId)) {
		events.push(event);
	}
	return events;
}

function isContiguous(events: EventEnvelope[]): boolean {
	for (let index = 0; index < events.length; index += 1) {
		if (events[index]?.seq !== index + 1) {
			return false;
		}
	}
	return true;
}

function conformanceOptions(expectedSeq: number): AppendOptions {
	return {
		expectedSeq,
		actor: { kind: "system", id: "conformance" },
		tenant: "conformance-tenant",
	};
}
