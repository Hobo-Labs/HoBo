import type { AsyncActorLease } from "@hobo/core";
import { serveActorProcess } from "@hobo/testing-conformance/actor-process";
import { createDaprActorJournal } from "../../src/actor-journal.js";
import { parseDaprRuntimeConfig } from "../../src/config.js";

const [httpEndpoint = "", stateStoreName = "", leaseTtlMs = ""] =
	process.argv.slice(2);
const journal = createDaprActorJournal({
	config: parseDaprRuntimeConfig({
		tenantId: "conformance",
		campId: "camp",
		httpEndpoint,
	}),
	stateStoreName,
	leaseTtlMs: Number(leaseTtlMs),
});
const leases = new Map<string, AsyncActorLease>();
const NO_LEASE: AsyncActorLease = {
	key: "",
	holderId: "",
	fenceToken: 0n,
	expiresAt: "",
	revalidate: async () => {},
	release: async () => {},
};

serveActorProcess({
	async acquire(key, holderId) {
		const lease = await journal.acquire(key, { holderId });
		leases.set(key, lease);
		return lease.fenceToken;
	},
	async append(key, eventId, expectedRevision) {
		const receipt = await journal.append(key, leases.get(key) ?? NO_LEASE, {
			eventId,
			expectedRevision,
			event: { type: "appended", eventId },
		});
		return receipt.revision;
	},
	async read(key) {
		const eventIds: string[] = [];
		for (;;) {
			const { events, revision } = await journal.read(key, {
				afterRevision: eventIds.length,
			});
			eventIds.push(...events.map(({ eventId }) => eventId));
			if (eventIds.length >= revision) return eventIds;
		}
	},
	async release(key) {
		await leases.get(key)?.release();
	},
});
