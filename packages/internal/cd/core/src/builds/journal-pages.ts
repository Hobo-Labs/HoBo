import {
	type DurableEventStore,
	EVENTSTORE_LIMITS,
	type EventPosition,
} from "@hobo/core";

export async function* journalPages(
	store: Pick<DurableEventStore, "readAll">,
	tenant: string,
	from?: EventPosition,
) {
	const limit = EVENTSTORE_LIMITS.maxReadPage;
	let after = from;
	while (true) {
		const start = after;
		let count = 0;
		for await (const item of store.readAll({
			tenant,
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
