import { join } from "node:path";
import {
	type OpenFencedStreamStore,
	streamFencingSuite,
} from "@hobo/testing-conformance/runtime-authoring";
import { describe, expect, it } from "vitest";
import {
	type ActorLocalJournal,
	createActorLocalJournal,
} from "../src/journal.js";

const TTL_MS = 1_000;
const HOLDER = "writer";
let nowMs = 0;

const fact = (type: string, eventId = type) => ({
	type,
	eventId,
	payload: new TextEncoder().encode("{}"),
	metadataJson: "{}",
	tenant: "acme",
});

const openRivetJournal: OpenFencedStreamStore = (dataDir) => {
	const journal = createActorLocalJournal(join(dataDir, "journal.sqlite"));
	return {
		async append(streamId, expectedRevision, types) {
			journal.append(
				streamId,
				expectedRevision,
				types.map((type) => fact(type)),
			);
		},
		async appendFenced(streamId, _expectedRevision, types, fence) {
			const appended = journal.appendLeased(
				streamId,
				HOLDER,
				fence,
				() => nowMs,
				types.map((type) => fact(type)),
			);
			if (!appended) throw new Error(`fence ${fence} is stale`);
		},
		claim(streamId) {
			nowMs += TTL_MS;
			const lease = journal.acquireLease(streamId, HOLDER, () => nowMs, TTL_MS);
			if (!lease) throw new Error(`lease on ${streamId} is held`);
			return lease.fenceToken;
		},
		read: async (streamId) => journal.readFacts(streamId),
		head: (streamId) => journal.head(streamId),
		close: () => journal.close(),
	};
};

describe("the Rivet actor-local journal as an event stream", () => {
	streamFencingSuite(openRivetJournal);
});

describe("where the Rivet journal differs from DurableEventStore", () => {
	const withJournal = (run: (journal: ActorLocalJournal) => void) => {
		const journal = createActorLocalJournal();
		try {
			run(journal);
		} finally {
			journal.close();
		}
	};

	it("appends a repeated event id again instead of deduplicating it", () =>
		withJournal((journal) => {
			journal.append("orders", 0, [fact("order.Placed", "event-1")]);
			journal.append("orders", 1, [fact("order.Placed", "event-1")]);
			expect(journal.readFacts("orders")).toHaveLength(2);
		}));

	it("accepts only the live lease's fence, not a higher one", () =>
		withJournal((journal) => {
			const lease = journal.acquireLease("orders", HOLDER, () => 0, TTL_MS);
			if (!lease) throw new Error("the first lease was refused");
			const append = (fence: bigint, atMs: number) =>
				journal.appendLeased("orders", HOLDER, fence, () => atMs, [
					fact("order.Placed"),
				]);
			expect(append(lease.fenceToken + 1n, 0)).toBeUndefined();
			expect(append(lease.fenceToken, TTL_MS)).toBeUndefined();
			expect(append(lease.fenceToken, TTL_MS - 1)).toEqual({ revision: 1 });
		}));

	it("refuses to commit an inbox command on a leased stream", () =>
		withJournal((journal) => {
			journal.acceptCommand({
				streamId: "orders",
				commandId: "command-1",
				digest: "digest",
				commandType: "place",
				payloadJson: "{}",
				expectedRevision: 0,
			});
			journal.acquireLease("orders", HOLDER, () => 0, TTL_MS);
			expect(() =>
				journal.commitCommand({
					streamId: "orders",
					commandId: "command-1",
					expectedRevision: 0,
					facts: [fact("order.Placed")],
				}),
			).toThrow(expect.objectContaining({ code: "MISSING_FENCE" }));
			expect(journal.readFacts("orders")).toEqual([]);
			expect(journal.loadCommand("orders", "command-1")?.status).toBe(
				"persisted",
			);
		}));
});
