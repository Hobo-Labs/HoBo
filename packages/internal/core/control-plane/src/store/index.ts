import type { EventEnvelope, EventStore, StreamHead } from "@hobo/core";

export type { EventEnvelope, EventStore } from "@hobo/core";

export async function collectStream(
	store: Pick<EventStore, "read">,
	streamId: string,
	fromSeq?: number,
): Promise<EventEnvelope[]> {
	const events: EventEnvelope[] = [];
	for await (const event of store.read(streamId, fromSeq)) events.push(event);
	return events;
}

function fenceOf(head: StreamHead | undefined): bigint | undefined {
	return head !== undefined && head.ownerEpoch > 0n
		? head.ownerEpoch
		: undefined;
}

export function currentFenceToken(
	store: Pick<EventStore, "getStreamHead">,
	streamId: string,
): bigint | undefined {
	return fenceOf(store.getStreamHead?.(streamId));
}

export interface StreamHeadStore extends Pick<EventStore, "getStreamHead"> {
	loadStreamHead?(streamId: string): Promise<StreamHead | undefined>;
}

export async function loadFenceToken(
	store: StreamHeadStore,
	streamId: string,
): Promise<bigint | undefined> {
	return store.loadStreamHead === undefined
		? currentFenceToken(store, streamId)
		: fenceOf(await store.loadStreamHead(streamId));
}
