import { createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import type { AsyncActorLease } from "@hobo/core";
import { serveActorProcess } from "@hobo/testing-conformance/actor-process";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import {
	createRivetDistributedJournal,
	createRivetDistributedJournalActor,
} from "../../src/distributed-actor.js";
import {
	createRivetCapabilityVerifier,
	issueRivetCapability,
} from "../../src/distributed-auth.js";

const [
	endpoint = "",
	token = "",
	httpPort = "",
	signingKey = "",
	leaseMs = "",
] = process.argv.slice(2);
const privateKey = createPrivateKey({
	key: Buffer.from(signingKey, "base64"),
	format: "der",
	type: "pkcs8",
});
const registry = setup({
	use: {
		hoboJournal: createRivetDistributedJournalActor(
			createRivetCapabilityVerifier({
				issuer: "station",
				audience: "journal",
				publicKey: createPublicKey(privateKey),
				nowMs: Date.now,
				authorize: ({ claims, actorKey }) =>
					claims.subject === "conformance" && actorKey[1] === "tenant",
			}),
			{ leaseMs: Number(leaseMs) },
		),
	},
	noWelcome: true,
	endpoint,
	token,
	startEngine: false,
	httpHost: "127.0.0.1",
	httpPort: Number(httpPort),
	shutdown: { disableSignalHandlers: true },
});
const { client } = await setupTest({ onTestFinished() {} }, registry);
const journal = createRivetDistributedJournal(client.hoboJournal, {
	tenantId: "tenant",
	campId: "camp",
	issueCapability: (operation) => {
		const issuedAtMs = Date.now();
		return issueRivetCapability(
			{
				...operation,
				issuer: "station",
				audience: "journal",
				subject: "conformance",
				capabilityId: randomUUID(),
				issuedAtMs,
				expiresAtMs: issuedAtMs + 30_000,
			},
			privateKey,
		);
	},
});
const leases = new Map<string, AsyncActorLease>();

serveActorProcess({
	async acquire(key, holderId) {
		const lease = await journal.actorHost.acquire(key, { holderId });
		leases.set(key, lease);
		return lease.fenceToken;
	},
	async append(key, eventId, expectedRevision) {
		const lease = leases.get(key);
		if (lease === undefined) throw new Error("STALE_LEASE: no lease");
		const receipt = await journal.append(key, lease, {
			eventId,
			expectedRevision,
			event: { type: "appended", eventId },
		});
		return receipt.revision;
	},
	async read(key) {
		const eventIds: string[] = [];
		for (;;) {
			const page = await journal.read(key, { afterRevision: eventIds.length });
			eventIds.push(...page.events.map(({ eventId }) => eventId));
			if (!page.hasMore) return eventIds;
		}
	},
	async release(key) {
		await leases.get(key)?.release();
	},
});
