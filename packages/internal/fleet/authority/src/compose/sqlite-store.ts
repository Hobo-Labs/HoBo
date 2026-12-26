import { EVENTSTORE_LIMITS, type EventPosition } from "@hobo/core";
import type { FleetEventStore } from "@hobo/fleet-core";
import {
	createRuntimeLocalEventStore,
	defaultDbPath,
} from "@hobo/runtime-local";

export type SqliteFleetStore = FleetEventStore & Readonly<{ close(): void }>;

export function createSqliteFleetStore(
	dataDir: string,
	now: () => number,
): SqliteFleetStore {
	const store = createRuntimeLocalEventStore({
		dataDir,
		dbPath: defaultDbPath(dataDir),
		clock: { now: () => new Date(now()).toISOString() },
	});
	const readAll: FleetEventStore["readAll"] = async function* (options) {
		let after: EventPosition | undefined = options?.after;
		let left = options?.limit ?? Number.POSITIVE_INFINITY;
		while (left > 0) {
			const limit = Math.min(left, EVENTSTORE_LIMITS.maxReadPage);
			let count = 0;
			for await (const item of store.readAll({
				limit,
				...(after !== undefined && { after }),
			})) {
				count++;
				after = item.position;
				yield item;
			}
			if (count < limit) return;
			left -= count;
		}
	};
	return { ...store, readAll };
}
