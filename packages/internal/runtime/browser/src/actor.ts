import type { EventEnvelope, EventInput } from "@hobo/core";
import { isJsonObject, type JsonValue } from "@hobo/core/json";
import type { BrowserEventStore } from "./browser-store.js";

export interface ActorRevision<S> {
	readonly revision: number;
	readonly value: S;
}

const ACTOR_STATE_UPDATED = "actor.StateUpdated";

type ActorStateUpdatedEvent<S extends JsonValue> = EventInput & {
	readonly type: typeof ACTOR_STATE_UPDATED;
	readonly data: { readonly value: S };
};

function foldActorState<S extends JsonValue>(
	current: ActorRevision<S>,
	event: EventEnvelope,
	decode: (value: JsonValue) => S,
): ActorRevision<S> {
	if (
		event.type !== ACTOR_STATE_UPDATED ||
		event.seq !== current.revision + 1 ||
		!isJsonObject(event.data) ||
		event.data.value === undefined
	)
		throw new Error("Invalid actor state");
	return { revision: event.seq, value: decode(event.data.value) };
}

export function browserActor<S extends JsonValue>(
	store: BrowserEventStore,
	key: string,
	initial: S,
	decode: (value: JsonValue) => S,
) {
	const journal = store.journal();
	const holderId = crypto.randomUUID();
	let mailbox = Promise.resolve();
	async function read(): Promise<ActorRevision<S>> {
		const saved = await store.loadSnapshot?.<S>(key);
		let current: ActorRevision<S> = {
			revision: saved?.seq ?? 0,
			value: saved ? decode(saved.state) : initial,
		};
		for await (const event of store.read(key, current.revision + 1))
			current = foldActorState(current, event, decode);
		return current;
	}
	function transact(expected: number | undefined, update?: (current: S) => S) {
		const delivery = mailbox.then(async () => {
			const current = await read();
			if (!update) return current;
			if (current.revision !== expected)
				throw new Error(
					"This list changed in another tab. Reopen it before editing.",
				);
			const lease = journal.acquireActorLease({
				key,
				holderId,
				leaseTtlMs: 5000,
			});
			try {
				const value = decode(update(current.value));
				const updated: ActorStateUpdatedEvent<S> = {
					type: ACTOR_STATE_UPDATED,
					data: { value },
				};
				await store.append(key, [updated], {
					expectedSeq: current.revision,
					actor: { kind: "system", id: holderId },
					tenant: "browser",
					fenceToken: lease.fenceToken,
				});
				const revision = current.revision + 1;
				if (revision % 16 === 0) await store.snapshot(key, value, revision);
				return { revision, value };
			} finally {
				journal.releaseActorLease(key, holderId, lease.fenceToken);
			}
		});
		mailbox = delivery.then(
			() => {},
			() => {},
		);
		return delivery;
	}
	return {
		read: () => transact(undefined),
		update: (revision: number, update: (current: S) => S) =>
			transact(revision, update),
	};
}
