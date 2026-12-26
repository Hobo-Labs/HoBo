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
	return createRuntimeLocalEventStore({
		dataDir,
		dbPath: defaultDbPath(dataDir),
		clock: { now: () => new Date(now()).toISOString() },
	});
}
