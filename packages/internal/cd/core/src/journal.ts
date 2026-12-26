import {
	type DurableEventStore,
	EVENTSTORE_LIMITS,
	type PositionedEvent,
	type ReadAllOptions,
} from "@hobo/core";

export type CdEventStore = Omit<DurableEventStore, "readAll"> & {
	readAll(
		options: ReadAllOptions & { readonly limit: number },
	): AsyncIterable<PositionedEvent>;
};

export async function* readJournal(
	store: Pick<CdEventStore, "readAll">,
	query: Omit<ReadAllOptions, "limit">,
): AsyncIterable<PositionedEvent> {
	const limit = EVENTSTORE_LIMITS.maxReadPage;
	let { after } = query;
	while (true) {
		const start = after;
		let count = 0;
		for await (const item of store.readAll({
			...query,
			limit,
			...(after !== undefined && { after }),
		})) {
			count++;
			after = item.position;
			yield item;
		}
		if (count < limit) return;
		if (after === undefined || (start !== undefined && after <= start))
			throw new Error("Non-monotonic journal");
	}
}
