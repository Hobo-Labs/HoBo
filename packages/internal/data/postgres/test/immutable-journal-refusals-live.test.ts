import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
	createPostgresImmutableJournalReplica,
	type PostgresImmutableJournalOptions,
} from "../src/fleet/immutable-journal.js";
import { LIVE_URL } from "./engine-support.js";
import { type LiveBackend, openLiveFleet } from "./fleet-live-support.js";

const sha256 = (text: string | Uint8Array) =>
	createHash("sha256").update(text).digest("hex");
const HEAD = "a".repeat(64);
const SEAL = { transitionId: "rollover", epoch: 1, digest: HEAD };
const FIRST_ENTRY = {
	epoch: 1,
	active: undefined,
	sealed: false,
	target: undefined,
	reason: `j:${"0".repeat(64)}:${HEAD}`,
	lossWindowMs: undefined,
	decidedAtMs: 0,
	decidedBy: "journal",
	members: undefined,
};

const optionsFor = (
	backend: PostgresImmutableJournalOptions["backend"],
): PostgresImmutableJournalOptions => ({
	member: {
		id: "a",
		provider: "provider-a",
		accountId: "account-a",
		resourceId: "resource-a",
		incarnation: "incarnation-a",
	},
	backend,
	anchorDigest: "f".repeat(64),
	initializationId: "init-a",
	controlPrefix: "hj_",
	maxDocumentBytes: 1024,
	authorize: async () => async () => {},
});

describe("PostgreSQL immutable journal configuration", () => {
	const unused = async (): Promise<never> => {
		throw new Error("configuration must be refused before any statement");
	};
	const options = optionsFor({
		id: "a",
		executor: { query: unused, session: unused },
	});
	const roles = { schema: "journal", ownerRole: "own", runtimeRole: "run" };

	it.each([
		["another backend", { backend: { ...options.backend, id: "b" } }],
		["a malformed anchor", { anchorDigest: "F".repeat(64) }],
		["an unusable initialization id", { initializationId: "has space" }],
		["a document limit below 1 KiB", { maxDocumentBytes: 1023 }],
		["a document limit above 7 MB", { maxDocumentBytes: 7_000_001 }],
	])("refuses %s", (_, change) => {
		expect(() =>
			createPostgresImmutableJournalReplica({ ...options, ...change }),
		).toThrow("invalid-configuration");
	});

	it.each([
		["one role for both sides", { ...roles, runtimeRole: "own" }],
		["a schema everyone can use", { ...roles, schema: "public" }],
	])("refuses a role boundary with %s", (_, roleBoundary) => {
		expect(() =>
			createPostgresImmutableJournalReplica({ ...options, roleBoundary }),
		).toThrow("invalid-role-boundary");
	});
});

describe.skipIf(!LIVE_URL)("PostgreSQL immutable journal refusals", () => {
	const live = openLiveFleet();
	afterAll(() => live.close());

	async function voter(): Promise<
		Pick<
			ReturnType<typeof createPostgresImmutableJournalReplica>,
			"replica"
		> & { backend: LiveBackend }
	> {
		const backend = await live.backend("a");
		const { replica, initializeFresh } = createPostgresImmutableJournalReplica(
			optionsFor(backend),
		);
		await initializeFresh(async () => {});
		expect(await replica.accept(FIRST_ENTRY)).toBe("accepted");
		return { backend, replica };
	}

	it("refuses a malformed request before it reaches the database", async () => {
		const { backend, replica } = await voter();
		backend.fault.up = false;
		for (const limit of [0, 1.5, 10_002])
			await expect(replica.read(limit)).rejects.toThrow("invalid-limit");
		await expect(replica.readDocument("short")).rejects.toThrow(
			"invalid-digest",
		);
		const large = "é".repeat(513);
		for (const [digest, body] of [
			[sha256("other"), "body"],
			[sha256(large), large],
		] as const)
			await expect(replica.writeDocument(digest, body)).rejects.toThrow(
				"invalid-document",
			);
		for (const change of [
			{ epoch: 0 },
			{ digest: "short" },
			{ transitionId: "" },
		])
			await expect(replica.seal({ ...SEAL, ...change })).rejects.toThrow(
				"invalid-seal",
			);
	});

	it("never returns a stored document that differs from its digest", async () => {
		const { backend, replica } = await voter();
		const body = "naïve";
		await replica.writeDocument(sha256(body), body);
		await replica.writeDocument(sha256(body), body);
		expect(await replica.readDocument(sha256(body))).toBe(body);
		expect(await replica.readDocument(sha256("absent"))).toBeUndefined();
		const oversized = "x".repeat(1025);
		await backend.run(`ALTER TABLE hj_journal_documents DISABLE TRIGGER USER;
			INSERT INTO hj_journal_documents (digest, body) VALUES
				('${sha256("expected")}', 'tampered'),
				('${sha256(oversized)}', '${oversized}');
			ALTER TABLE hj_journal_documents ENABLE TRIGGER USER`);
		for (const digest of [sha256("expected"), sha256(oversized)])
			await expect(replica.readDocument(digest)).rejects.toThrow(
				"invalid-document",
			);
	});

	it("refuses a database that another member initialized", async () => {
		const { backend } = await voter();
		const { replica } = createPostgresImmutableJournalReplica({
			...optionsFor(backend),
			initializationId: "init-restored",
		});
		await expect(replica.read()).rejects.toThrow("identity-unverified");
		await expect(replica.seal(SEAL)).rejects.toThrow("identity-unverified");
	});

	it("seals only the entry the caller names", async () => {
		const { replica } = await voter();
		expect(await replica.seal({ ...SEAL, epoch: 2 })).toBe("conflict");
		expect(await replica.seal({ ...SEAL, digest: "b".repeat(64) })).toBe(
			"conflict",
		);
		expect(await replica.seal(SEAL)).toBe("sealed");
	});

	it("resolves a seal whose COMMIT reply was lost by reading what was stored", async () => {
		const { backend, replica } = await voter();
		backend.fault.loseReplyTo = /^COMMIT$/u;
		expect(await replica.seal(SEAL)).toBe("duplicate");
		backend.fault.loseReplyTo = /FOR UPDATE$/u;
		expect(await replica.seal({ ...SEAL, transitionId: "other" })).toBe(
			"conflict",
		);
	});

	it("reports a seal that did not commit as unknown and leaves it retryable", async () => {
		const { backend, replica } = await voter();
		backend.fault.loseReplyTo = /^UPDATE hj_journal_info/u;
		await expect(replica.seal(SEAL)).rejects.toThrow("outcome-unknown");
		expect(await replica.seal(SEAL)).toBe("sealed");
	});
});
