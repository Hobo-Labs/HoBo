import type {
	AppendOptions,
	AppendResult,
	DurableCommitRequest,
	DurableCommitResult,
	DurableEffectInput,
	DurableEventStore,
	EventEnvelope,
	EventInput,
	PositionedEvent,
} from "@hobo/core";
import { CLOUD_EVENTS } from "../events.js";
import type { StreamHeadStore } from "../store/index.js";
import { TenantLifecycleError } from "./errors.js";
import {
	TENANT_LIFECYCLE_STREAMS,
	type TenantLifecycleOperator,
} from "./facts.js";
import {
	KeyRing,
	type TenantKeyCustody,
	type TenantKeyStore,
	type TenantKeyWrapper,
} from "./keys.js";
import {
	openEvent,
	type PersonalDataPolicy,
	pseudonymousActor,
	sealEvent,
} from "./sealing.js";

export interface SealedEventStoreOptions {
	readonly journal: DurableEventStore & StreamHeadStore;
	readonly operator: TenantLifecycleOperator;
	readonly keys: TenantKeyStore;
	readonly wrapper: TenantKeyWrapper;
	readonly personalData?: PersonalDataPolicy;
	readonly admitEffect?: (effect: DurableEffectInput) => boolean;
}

const RING_EVENTS = 256;

export function createSealedEventStore(
	options: SealedEventStoreOptions,
	custody: TenantKeyCustody,
): DurableEventStore {
	const { journal, keys } = options;
	const policy = options.personalData ?? (() => []);
	const ring = () => new KeyRing(custody);

	async function refuseClosed(tenant: string): Promise<void> {
		if ((await keys.closure(tenant)) !== undefined)
			throw new TenantLifecycleError(
				"tenant-closed",
				`tenant ${tenant} is closed to new events`,
			);
	}

	async function write<T extends AppendResult>(
		streamId: string,
		events: readonly EventInput[],
		append: AppendOptions,
		store: (events: EventInput[], append: AppendOptions) => Promise<T>,
	): Promise<T> {
		const { tenant, actor } = append;
		if (
			streamId.startsWith(TENANT_LIFECYCLE_STREAMS) &&
			tenant !== options.operator.tenant
		)
			throw new TenantLifecycleError(
				"reserved-stream",
				`${streamId} holds only the operator's receipts`,
			);
		const erasureOnly =
			events.length > 0 &&
			events.every(({ type }) => type === CLOUD_EVENTS.SubjectErasureRequested);
		if (!erasureOnly) await refuseClosed(tenant);
		const held = ring();
		const key = await held.writing({ tenant });
		if (key === "shredded")
			throw new TenantLifecycleError(
				"tenant-closed",
				`tenant ${tenant} is erased`,
			);
		const scope = { tenant, streamId, actor };
		const inputs: EventInput[] = [];
		for (const event of events)
			inputs.push(await sealEvent(held, key, scope, event, policy));
		const result = await store(inputs, {
			...append,
			actor: pseudonymousActor(key, actor),
		});
		const unconfirmed = (error: Error) => {
			if (
				error instanceof TenantLifecycleError &&
				error.code === "tenant-closed"
			)
				throw error;
			throw new TenantLifecycleError(
				"append-unconfirmed",
				`the events of ${streamId} are stored, but the key store could not confirm them: ${error.message}`,
			);
		};
		if (!erasureOnly) await refuseClosed(tenant).catch(unconfirmed);
		const open = async (stored: readonly EventEnvelope[]) => {
			const out: EventEnvelope[] = [];
			for (const event of stored)
				out.push(await openEvent(held, event).catch(unconfirmed));
			return out;
		};
		return {
			...result,
			appended: await open(result.appended),
			deduped: await open(result.deduped),
		};
	}

	async function* openAll<T>(
		items: AsyncIterable<T>,
		open: (held: KeyRing, item: T) => Promise<T>,
	): AsyncGenerator<T> {
		let held = ring();
		let used = 0;
		for await (const item of items) {
			if (used === RING_EVENTS) {
				held = ring();
				used = 0;
			}
			used += 1;
			yield await open(held, item);
		}
	}

	const store: DurableEventStore & StreamHeadStore = {
		async append(streamId, events, append) {
			return write(streamId, events, append, (sealed, scope) =>
				journal.append(streamId, sealed, scope),
			);
		},
		async commit(request: DurableCommitRequest): Promise<DurableCommitResult> {
			for (const effect of request.effects ?? [])
				if (options.admitEffect?.(effect) !== true)
					throw new TenantLifecycleError(
						"effect-unsealed",
						`a ${effect.kind} effect would leave the journal unsealed`,
					);
			return write(
				request.streamId,
				request.events,
				request.append,
				(events, append) => journal.commit({ ...request, events, append }),
			);
		},
		read: (streamId, fromSeq) =>
			openAll(journal.read(streamId, fromSeq), openEvent),
		readAll: (page: Parameters<DurableEventStore["readAll"]>[0]) =>
			openAll<PositionedEvent>(
				journal.readAll(page),
				async (held, { position, event }) => ({
					position,
					event: await openEvent(held, event),
				}),
			),
		subscribe(filter, handler) {
			let tail: Promise<void> = Promise.resolve();
			let stopped = false;
			const subscription = journal.subscribe(filter, (event) => {
				const delivery = tail.then(async () => {
					if (stopped) return;
					const opened = await openEvent(ring(), event);
					if (!stopped) await handler(opened);
				});
				tail = delivery.catch(() => {});
				return delivery;
			});
			return {
				unsubscribe() {
					stopped = true;
					subscription.unsubscribe();
				},
			};
		},
		async snapshot(streamId) {
			throw new TenantLifecycleError(
				"snapshot-unsealed",
				`a snapshot of ${streamId} would outlive an erasure`,
			);
		},
	};
	if (journal.getStreamHead)
		store.getStreamHead = (streamId) => journal.getStreamHead?.(streamId);
	if (journal.loadStreamHead)
		store.loadStreamHead = journal.loadStreamHead.bind(journal);
	if (journal.claimSubscription && journal.renewSubscription)
		Object.assign(store, {
			claimSubscription: journal.claimSubscription.bind(journal),
			renewSubscription: journal.renewSubscription.bind(journal),
			releaseSubscription: journal.releaseSubscription?.bind(journal),
			loadCheckpoint: journal.loadCheckpoint?.bind(journal),
			commitCheckpoint: journal.commitCheckpoint?.bind(journal),
			resetCheckpoint: journal.resetCheckpoint?.bind(journal),
		});
	return Object.freeze(store);
}
