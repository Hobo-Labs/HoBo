import type {
	AppendOptions,
	DurableCommitRequest,
	DurableCommitResult,
	DurableEffectInput,
	DurableEventStore,
	EventEnvelope,
	EventInput,
	PositionedEvent,
	ReadAllOptions,
} from "@hobo/core";
import { TenantLifecycleError } from "./errors.js";
import { KeyRing, type TenantKeyStore, type TenantKeyWrapper } from "./keys.js";
import {
	openEvent,
	type PersonalDataPolicy,
	pseudonymousActor,
	sealEvent,
} from "./sealing.js";

export interface SealedEventStoreOptions {
	readonly journal: DurableEventStore;
	readonly keys: TenantKeyStore;
	readonly wrapper: TenantKeyWrapper;
	readonly personalData?: PersonalDataPolicy;
	readonly admitEffect?: (effect: DurableEffectInput) => boolean;
}

const RING_EVENTS = 256;

export function createSealedEventStore(
	options: SealedEventStoreOptions,
): DurableEventStore {
	const { journal, keys, wrapper } = options;
	const policy = options.personalData ?? (() => []);
	const ring = () => new KeyRing(keys, wrapper);

	async function sealed(
		streamId: string,
		events: readonly EventInput[],
		append: AppendOptions,
	): Promise<{ events: EventInput[]; append: AppendOptions }> {
		const closure = await keys.closure(append.tenant);
		const held = ring();
		const key = await held.writing({ tenant: append.tenant });
		if (closure !== undefined || key === "shredded")
			throw new TenantLifecycleError(
				"tenant-closed",
				`tenant ${append.tenant} is closed to new events`,
			);
		const scope = { tenant: append.tenant, streamId, actor: append.actor };
		const inputs: EventInput[] = [];
		for (const event of events)
			inputs.push(await sealEvent(held, key, scope, event, policy));
		return {
			events: inputs,
			append: { ...append, actor: pseudonymousActor(key, append.actor) },
		};
	}

	async function opened<
		T extends { appended: EventEnvelope[]; deduped: EventEnvelope[] },
	>(result: T): Promise<T> {
		const held = ring();
		const open = async (events: readonly EventEnvelope[]) => {
			const out: EventEnvelope[] = [];
			for (const event of events) out.push(await openEvent(held, event));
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

	const store: DurableEventStore = {
		async append(streamId, events, append) {
			const next = await sealed(streamId, events, append);
			return opened(await journal.append(streamId, next.events, next.append));
		},
		async commit(request: DurableCommitRequest): Promise<DurableCommitResult> {
			for (const effect of request.effects ?? [])
				if (options.admitEffect?.(effect) !== true)
					throw new TenantLifecycleError(
						"effect-unsealed",
						`a ${effect.kind} effect would leave the journal unsealed`,
					);
			const next = await sealed(
				request.streamId,
				request.events,
				request.append,
			);
			return opened(await journal.commit({ ...request, ...next }));
		},
		read: (streamId, fromSeq) =>
			openAll(journal.read(streamId, fromSeq), openEvent),
		readAll: (all?: ReadAllOptions) =>
			openAll<PositionedEvent>(
				journal.readAll(all),
				async (held, { position, event }) => ({
					position,
					event: await openEvent(held, event),
				}),
			),
		subscribe(filter, handler) {
			let tail: Promise<void> = Promise.resolve();
			return journal.subscribe(filter, (event) => {
				const delivery = tail.then(async () =>
					handler(await openEvent(ring(), event)),
				);
				tail = delivery.catch(() => {});
				return delivery;
			});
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
