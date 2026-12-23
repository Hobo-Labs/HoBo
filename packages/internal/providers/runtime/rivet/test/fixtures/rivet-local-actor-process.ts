import "../../../../../../../test/setup/install-sqlite-provider.ts";
import type { FoldEvent } from "@hobo/core";
import { isJsonString } from "@hobo/core/json";
import { serveActorProcess } from "@hobo/testing-conformance/actor-process";
import {
	createRivetActorHost,
	type RivetActorLease,
} from "../../src/actor-host.js";
import { createActorLocalJournal } from "../../src/journal.js";

const [path = "", leaseTtlMs = ""] = process.argv.slice(2);
const host = createRivetActorHost({
	journal: createActorLocalJournal(path),
	leaseTtlMs: Number(leaseTtlMs),
});
const leases = new Map<string, RivetActorLease>();
const stateOf = (key: string) =>
	host.state<readonly string[]>(key, {
		initialState: [],
		fold: (eventIds, event: FoldEvent) =>
			isJsonString(event.eventId) ? [...eventIds, event.eventId] : eventIds,
	});

serveActorProcess({
	async acquire(key, holderId) {
		const lease = host.acquire(key, { holderId });
		leases.set(key, lease);
		return lease.fenceToken;
	},
	async append(key, eventId) {
		const lease = leases.get(key);
		if (lease === undefined) throw new Error("stale lease: none held");
		return stateOf(key).append(lease, { type: "appended", eventId }).seq;
	},
	async read(key) {
		return stateOf(key).read().state;
	},
	async release(key) {
		leases.get(key)?.release();
	},
});
