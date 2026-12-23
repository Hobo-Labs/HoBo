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
	ReadAllOptions,
} from "@hobo/core";
import { CLOUD_EVENTS } from "../events.js";
import { TenantLifecycleError } from "./errors.js";
import {
	everyEvent,
	TENANT_LIFECYCLE_STREAMS,
	type TenantLifecycleOperator,
} from "./facts.js";
import { KeyRing, type TenantKeyStore, type TenantKeyWrapper } from "./keys.js";
import {
	openEvent,
	type PersonalDataPolicy,
	pseudonymousActor,
	sealEvent,
	sealOf,
} from "./sealing.js";

export interface SealedEventStoreOptions {
	readonly journal: DurableEventStore;
	readonly operator: TenantLifecycleOperator;
	readonly keys: TenantKeyStore;
	readonly wrapper: TenantKeyWrapper;
	readonly personalData?: PersonalDataPolicy;
	readonly admitEffect?: (effect: DurableEffectInput) => boolean;
}

const RING_EVENTS = 256;

export function tenantKeyRing(
	options: Pick<SealedEventStoreOptions, "journal" | "keys" | "wrapper">,
): KeyRing {
	return new KeyRing({
		keys: options.keys,
		wrapper: options.wrapper,
		async sealedBefore(tenant) {
			for await (const { event } of everyEvent(options.journal, { tenant }))
				if (sealOf(event) !== undefined) return true;
			return false;
		},
	});
}

export function createSealedEventStore(
	options: SealedEventStoreOptions,
): DurableEventStore {
	const { journal, keys } = options;
	const policy = options.personalData ?? (() => []);
	const ring = () => tenantKeyRing(options);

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
		if (!erasureOnly) await refuseClosed(tenant);
		const open = async (stored: readonly EventEnvelope[]) => {
			const out: EventEnvelope[] = [];
			for (const event of stored)
				out.push((await openEvent(held, event)) ?? event);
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
		open: (held: KeyRing, item: T) => Promise<T | undefined>,
	): AsyncGenerator<T> {
		let held = ring();
		let used = 0;
		for await (const item of items) {
			if (used === RING_EVENTS) {
				held = ring();
				used = 0;
			}
			used += 1;
			const next = await open(held, item);
			if (next !== undefined) yield next;
		}
	}

	const store: DurableEventStore = {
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
		readAll: (all?: ReadAllOptions) =>
			openAll<PositionedEvent>(
				journal.readAll(all),
				async (held, { position, event }) => {
					const opened = await openEvent(held, event);
					return opened && { position, event: opened };
				},
			),
		subscribe(filter, handler) {
			let tail: Promise<void> = Promise.resolve();
			let stopped = false;
			const subscription = journal.subscribe(filter, (event) => {
				const delivery = tail.then(async () => {
					if (stopped) return;
					const opened = await openEvent(ring(), event);
					if (opened !== undefined && !stopped) await handler(opened);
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
