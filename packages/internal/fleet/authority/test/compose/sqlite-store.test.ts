import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENTSTORE_LIMITS, readJournal } from "@hobo/core";
import { KeyAlgorithm, parseKeyId } from "@hobo/fleet-core";
import { createAuditChain } from "@hobo/fleet-core/audit";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	createSqliteFleetStore,
	type SqliteFleetStore,
} from "../../src/compose/sqlite-store.js";
import { memoryAuditLog } from "../ops/harness.js";

const PAGE = EVENTSTORE_LIMITS.maxReadPage;
const actor = { kind: "service", id: "test" } as const;
let dir: string;
let store: SqliteFleetStore;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "fleet-sqlite-store-"));
	store = createSqliteFleetStore(dir, Date.now);
});
afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});
async function fill(count: number) {
	const batch = EVENTSTORE_LIMITS.maxBatchEvents;
	for (let seq = 0; seq < count; seq += batch)
		await store.append(
			"fleet-member-dev_a",
			Array.from({ length: Math.min(batch, count - seq) }, () => ({
				type: "fleet.Test",
				data: {},
			})),
			{ expectedSeq: seq, actor, tenant: "acme" },
		);
}

it("reads a journal longer than one page to the end", async () => {
	await fill(PAGE + 1);
	const seqs: number[] = [];
	for await (const { event } of readJournal(store)) seqs.push(event.seq);
	expect(seqs).toHaveLength(PAGE + 1);
	const limited: number[] = [];
	for await (const { event } of store.readAll({ limit: 2 }))
		limited.push(event.seq);
	expect(limited).toEqual([1, 2]);
});

it("resumes the audit chain after a signing outage longer than a page", async () => {
	const { log, entries } = memoryAuditLog();
	const { privateKey } = generateKeyPairSync("ed25519");
	let down = true;
	const chain = createAuditChain({
		store,
		log,
		signer: {
			keyId: parseKeyId("authority#1"),
			algorithm: KeyAlgorithm.EDDSA,
			async sign(bytes) {
				if (down) throw new Error("signing unavailable");
				return new Uint8Array(sign(null, bytes, privateKey));
			},
		},
		incarnation: 1,
		now: Date.now,
	});
	await fill(PAGE + 2);
	await expect(chain.tick()).rejects.toThrow("signing unavailable");
	await expect(chain.tick()).rejects.toThrow("signing unavailable");
	expect(entries).toHaveLength(PAGE + 1);
	down = false;
	await chain.tick();
	expect(entries.length).toBeGreaterThanOrEqual(PAGE + 2);
});
