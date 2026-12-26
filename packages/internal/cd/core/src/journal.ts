import type {
	DurableEventStore,
	PositionedEvent,
	ReadAllOptions,
} from "@hobo/core";

export { readJournal } from "@hobo/core";

export type CdEventStore = Omit<DurableEventStore, "readAll"> & {
	readAll(
		options: ReadAllOptions & { readonly limit: number },
	): AsyncIterable<PositionedEvent>;
};
