import {
	type DurableEventStore,
	EVENTSTORE_LIMITS,
	readJournal,
} from "../src/index.js";

declare const store: DurableEventStore;

store.readAll({ limit: EVENTSTORE_LIMITS.maxReadPage });
readJournal(store, { tenant: "acme" });

// @ts-expect-error
store.readAll();
// @ts-expect-error
store.readAll({ tenant: "acme" });
