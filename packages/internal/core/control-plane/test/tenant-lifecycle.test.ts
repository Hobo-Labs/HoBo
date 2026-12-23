import type { EventInput, PrincipalRef } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { subjectErasureRequested } from "../src/events.js";
import { collectStream } from "../src/store/index.js";
import {
	createTenantKeyWrapper,
	createTenantLifecycle,
	createTenantRecoveryService,
	subjectErasureComplete,
	type TenantLifecycleOptions,
	tenantErasureComplete,
	tenantLifecycleStream,
} from "../src/tenant-lifecycle/index.js";
import { memoryJournal, memoryKeys } from "./support/memory-tenancy.js";

const ALICE: PrincipalRef = { kind: "user", id: "user:alice" };
const YARD: PrincipalRef = { kind: "system", id: "yard" };

function harness(options: Partial<TenantLifecycleOptions> = {}) {
	const journal = memoryJournal();
	const keys = memoryKeys();
	const lifecycle = createTenantLifecycle({
		journal: journal.journal,
		keys: keys.keys,
		wrapper: createTenantKeyWrapper(new Uint8Array(32).fill(7)),
		operator: { tenant: "operator", actor: YARD },
		clock: { now: () => "2026-12-02T00:00:00.000Z" },
		...options,
	});
	const append = async (
		tenant: string,
		streamId: string,
		event: EventInput,
		actor = YARD,
	) =>
		lifecycle.store.append(streamId, [event], {
			expectedSeq: (await collectStream(lifecycle.store, streamId)).length,
			tenant,
			actor,
		});
	return { journal, keys, lifecycle, append };
}

const REQUESTED: EventInput = {
	type: "deployment.Requested",
	data: { image: "web:1", requestedBy: "user:alice" },
	meta: { idempotencyKey: "request-1" },
};

async function requestErasure(h: ReturnType<typeof harness>, tenant = "acme") {
	await h.append(
		tenant,
		`deployment:${tenant}`,
		subjectErasureRequested({ subject: "user:alice" }),
	);
}

describe("sealed tenant journal", () => {
	it("stores no tenant data in the clear and reads it back unchanged", async () => {
		const h = harness();
		await h.append("acme", "deployment:acme", REQUESTED, {
			kind: "agent",
			id: "builder",
			delegatedBy: ALICE,
		});
		expect(h.journal.bytes()).not.toMatch(/alice|web:1/);
		const [event] = await collectStream(h.lifecycle.store, "deployment:acme");
		expect(event).toMatchObject({
			...REQUESTED,
			actor: { id: "builder", delegatedBy: ALICE },
		});
		const again = await h.append("acme", "deployment:acme", REQUESTED);
		expect(again).toMatchObject({ appended: [], deduped: [event] });
	});

	it("does not open a sealed event moved to another tenant or stream", async () => {
		const h = harness();
		await h.append("acme", "deployment:acme", REQUESTED);
		const [event] = h.journal.backup();
		if (!event) throw new Error("no event");
		h.journal.restore([{ ...event, streamId: "deployment:other" }]);
		await expect(
			collectStream(h.lifecycle.store, "deployment:other"),
		).rejects.toMatchObject({ code: "sealed-event-invalid" });
	});

	it("refuses effects and snapshots that would keep a copy outside the seal", async () => {
		const h = harness();
		const request = {
			streamId: "deployment:acme",
			events: [REQUESTED],
			append: { expectedSeq: 0, tenant: "acme", actor: ALICE },
			effects: [
				{
					kind: "outbox" as const,
					destination: "mail",
					idempotencyKey: "1",
					payload: { to: "user:alice" },
				},
			],
		};
		await expect(h.lifecycle.store.commit(request)).rejects.toMatchObject({
			code: "effect-unsealed",
		});
		await expect(
			h.lifecycle.store.snapshot("deployment:acme", {}, 1),
		).rejects.toMatchObject({ code: "snapshot-unsealed" });
		expect(h.journal.backup()).toEqual([]);
	});
});

describe("subject erasure", () => {
	it("shreds the subject, keeps the deployment facts, and survives a restored journal", async () => {
		const h = harness();
		await h.append("acme", "deployment:acme", REQUESTED, ALICE);
		await h.append("globex", "deployment:globex", REQUESTED, ALICE);
		await requestErasure(h);
		const backup = h.journal.backup();
		const [receipt, ...others] = await h.lifecycle.processErasures();
		expect(others).toEqual([]);
		expect(receipt).toMatchObject({ tenant: "acme", residualEvents: 0 });
		expect(await h.lifecycle.processErasures()).toEqual([]);

		h.journal.restore(backup);
		const [erased] = await collectStream(h.lifecycle.store, "deployment:acme");
		expect(erased?.data).toEqual({
			image: "web:1",
			requestedBy: `subject:${receipt?.subject}`,
		});
		expect(JSON.stringify(erased?.actor)).not.toContain("alice");
		const [kept] = await collectStream(h.lifecycle.store, "deployment:globex");
		expect(kept?.actor).toEqual(ALICE);
	});

	it("reports the events in which the subject is still readable", async () => {
		const plain = harness();
		await plain.append("acme", "deployment:acme", {
			type: "deployment.Noted",
			data: { note: "asked by user:alice", email: "a@example.test" },
		});
		await requestErasure(plain);
		const [incomplete] = await plain.lifecycle.processErasures();
		expect(incomplete && subjectErasureComplete(incomplete)).toBe(false);

		const declared = harness({
			personalData: ({ type }) =>
				type === "deployment.Noted"
					? [{ subject: "user:alice", path: ["note"] }]
					: [],
		});
		await declared.append("acme", "deployment:acme", {
			type: "deployment.Noted",
			data: { note: "asked by user:alice" },
		});
		await requestErasure(declared);
		const [complete] = await declared.lifecycle.processErasures();
		expect(complete && subjectErasureComplete(complete)).toBe(true);
	});

	it("replays an erasure that only the journal or only the key store remembers", async () => {
		const h = harness();
		await h.append("acme", "deployment:acme", REQUESTED, ALICE);
		await h.lifecycle.close("globex");
		const early = { journal: h.journal.backup(), keys: h.keys.backup() };
		await requestErasure(h);
		await h.lifecycle.processErasures();

		h.keys.restore(early.keys);
		expect(await h.lifecycle.reconcile()).toMatchObject({ shredded: 1 });
		const [event] = await collectStream(h.lifecycle.store, "deployment:acme");
		expect(JSON.stringify(event)).not.toContain("alice");

		h.journal.restore(early.journal);
		expect(await h.lifecycle.reconcile()).toMatchObject({ recorded: 1 });
		expect(await h.lifecycle.reconcile()).toMatchObject({ recorded: 0 });
	});
});

describe("tenant closure and erasure", () => {
	it("closes, exports and erases one tenant without touching another", async () => {
		const h = harness();
		await h.append("acme", "deployment:acme", REQUESTED, ALICE);
		await h.append("globex", "deployment:globex", REQUESTED, ALICE);
		const backup = h.journal.backup();
		const erase = (statement: string, confirm = "acme") =>
			h.lifecycle.erase({ tenant: "acme", confirm, statement });
		await expect(erase("waiver:asked")).rejects.toMatchObject({
			code: "tenant-open",
		});
		await h.lifecycle.close("acme");
		await expect(
			h.append("acme", "deployment:acme", REQUESTED),
		).rejects.toMatchObject({ code: "tenant-closed" });

		const lines: string[] = [];
		const exported = await h.lifecycle.export("acme", async (line) => {
			lines.push(line);
		});
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("user:alice");
		await expect(
			erase(`backup:sha256:${"0".repeat(64)}`),
		).rejects.toMatchObject({ code: "erasure-evidence-stale" });
		await expect(
			erase(`backup:${exported.digest}`, "globex"),
		).rejects.toMatchObject({ code: "confirmation-mismatch" });
		const receipt = await erase(`backup:${exported.digest}`);
		expect(tenantErasureComplete(receipt)).toBe(true);
		expect(await erase("waiver:again")).toEqual(receipt);

		h.journal.restore(backup);
		expect(await h.lifecycle.reconcile()).toMatchObject({ recorded: 2 });
		const [gone] = await collectStream(h.lifecycle.store, "deployment:acme");
		expect(gone).toMatchObject({ data: {}, meta: { erased: true } });
		const [kept] = await collectStream(h.lifecycle.store, "deployment:globex");
		expect(kept).toMatchObject(REQUESTED);
	});

	it("refuses evidence older than the tenant's newest event", async () => {
		const h = harness();
		const { digest } = await h.lifecycle.export("acme", async () => {});
		await h.append("acme", "deployment:acme", REQUESTED);
		await h.lifecycle.close("acme");
		await expect(
			h.lifecycle.erase({
				tenant: "acme",
				confirm: "acme",
				statement: `backup:${digest}`,
			}),
		).rejects.toMatchObject({ code: "erasure-evidence-stale" });
	});

	it("keeps a tenant open while it still holds resources, and never closes the operator", async () => {
		const h = harness({ closureBlockers: async () => ["deployment web"] });
		await expect(h.lifecycle.close("acme")).rejects.toMatchObject({
			code: "closure-blocked",
		});
		await expect(h.lifecycle.close("operator")).rejects.toMatchObject({
			code: "operator-tenant",
		});
		await h.append("acme", "deployment:acme", REQUESTED);
	});

	it("does not call an erasure complete while plaintext events remain", async () => {
		const h = harness();
		await h.journal.journal.append("deployment:acme", [REQUESTED], {
			expectedSeq: 0,
			tenant: "acme",
			actor: ALICE,
		});
		await h.lifecycle.close("acme");
		const receipt = await h.lifecycle.erase({
			tenant: "acme",
			confirm: "acme",
			statement: "waiver:owner asked",
		});
		expect(tenantErasureComplete(receipt)).toBe(false);
	});

	it("ignores a forged receipt that the operator's key did not seal", async () => {
		const h = harness();
		await h.append("acme", "deployment:acme", REQUESTED);
		await h.journal.journal.append(
			tenantLifecycleStream("acme"),
			[
				{
					type: "tenant.Erased",
					data: {
						tenant: "acme",
						statement: "waiver:forged",
						shreddedAt: "2026-12-01T00:00:00.000Z",
						unsealedEvents: 0,
					},
				},
			],
			{ expectedSeq: 0, tenant: "operator", actor: YARD },
		);
		expect(await h.lifecycle.reconcile()).toMatchObject({ shredded: 0 });
	});
});

describe("tenant recovery service", () => {
	it("reconciles erasures whenever the journal's writer changes", async () => {
		let writer = "a";
		const calls: string[] = [];
		const service = createTenantRecoveryService({
			journal: {
				tick: async () => calls.push("tick"),
				writer: () => writer,
				backups: async () => [],
				restore: async ({ into }) => into,
			},
			lifecycle: {
				processErasures: async () => {
					calls.push("erase");
					return [];
				},
				reconcile: async () => {
					calls.push("reconcile");
					return { closed: 0, shredded: 0, recorded: 0, subjects: [] };
				},
			},
		});
		await service.tick();
		await service.tick();
		writer = "b";
		await service.tick();
		expect(calls).toEqual([
			"tick",
			"reconcile",
			"tick",
			"erase",
			"tick",
			"reconcile",
		]);
	});
});
