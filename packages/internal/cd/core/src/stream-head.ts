import type { EventStore, StreamHead } from "@hobo/core";

export type StreamHeadSource = Pick<EventStore, "getStreamHead"> & {
	loadStreamHead?(streamId: string): Promise<StreamHead | undefined>;
};

export async function readStreamHead(
	store: StreamHeadSource,
	streamId: string,
): Promise<StreamHead | undefined> {
	if (store.loadStreamHead) return store.loadStreamHead(streamId);
	if (store.getStreamHead) return store.getStreamHead(streamId);
	throw new Error(`The store cannot read the head of ${streamId}`);
}
