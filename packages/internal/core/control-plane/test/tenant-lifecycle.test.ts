import type { EventEnvelope, EventInput, PrincipalRef } from "@hobo/core";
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

const NOTHING = { subjects: [], failures: [] };

function noted(data: EventInput["data"]): EventInput {
	return { type: "deployment.Noted", data };
}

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

	it("deduplicates only events that carry an idempotency key", async () => {
		const h = harness();
		for (const n of [1, 2])
			await h.append("acme", "web", {
				...noted({ n }),
				meta: { idempotencyKey: "" },
			});
		expect(await collectStream(h.lifecycle.store, "web")).toHaveLength(2);
	});

	it("delivers nothing after an unsubscribe", async () => {
		const base = memoryJournal();
		let deliver: ((event: EventEnvelope) => void | Promise<void>) | undefined;
		const h = harness({
			journal: {
				...base.journal,
				subscribe: (_filter, handler) => {
					deliver = handler;
					return { unsubscribe() {} };
				},
			},
		});
		await h.append("acme", "web", noted({}));
		const [event] = base.backup();
		if (!event) throw new Error("no event");
		const seen: string[] = [];
		const subscription = h.lifecycle.store.subscribe({}, ({ id }) => {
			seen.push(id);
			subscription.unsubscribe();
		});
		await Promise.all([deliver?.(event), deliver?.(event)]);
		expect(seen).toEqual([event.id]);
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
		const first = await h.lifecycle.processErasures();
		const [receipt] = first.subjects;
		expect(first).toMatchObject({ subjects: [{}], failures: [] });
		expect(receipt).toMatchObject({ tenant: "acme", residualEvents: 0 });
		expect(await h.lifecycle.processErasures()).toEqual(NOTHING);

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
		const [incomplete] = (await plain.lifecycle.processErasures()).subjects;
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
		const [complete] = (await declared.lifecycle.processErasures()).subjects;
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

describe("subject erasure under failure", () => {
	it("handles a person's own request once, even after a crash before the receipt", async () => {
		let crash = true;
		const base = memoryJournal();
		const h = harness({
			journal: {
				...base.journal,
				append: async (streamId, events, scope) => {
					if (crash && streamId.startsWith("tenant-lifecycle:"))
						throw new Error("crash");
					return base.journal.append(streamId, events, scope);
				},
			},
		});
		await h.append("acme", "web", noted({ note: "by user:alice" }));
		await h.append(
			"acme",
			"web",
			subjectErasureRequested({ subject: "user:alice" }),
			ALICE,
		);
		await expect(h.lifecycle.processErasures()).rejects.toThrow("crash");
		crash = false;
		const { subjects } = await h.lifecycle.processErasures();
		expect(subjects).toMatchObject([{ residualEvents: 1 }]);
		expect(await h.lifecycle.processErasures()).toEqual(NOTHING);
		expect(await h.lifecycle.reconcile()).toMatchObject({
			recorded: 0,
			...NOTHING,
		});
	});

	it.each([
		{ name: "one field", alice: ["c"], bob: ["c"], bobs: "mail" },
		{
			name: "a field inside a field",
			alice: ["c"],
			bob: ["c", "email"],
			bobs: "mail",
		},
		{
			name: "a text array index",
			alice: ["c", "email"],
			bob: ["list", "0"],
			bobs: "item",
		},
	] as const)(
		"hides $name of two people when either is erased",
		async ({ alice, bob, bobs }) => {
			const data = { c: { email: "mail" }, list: ["item"] };
			for (const [subject, secret] of [
				["user:alice", "mail"],
				["user:bob", bobs],
			] as const) {
				const h = harness({
					personalData: ({ type }) =>
						type === "deployment.Noted"
							? [
									{ subject: "user:alice", path: [...alice] },
									{
										subject: "user:bob",
										path: [...bob],
									},
								]
							: [],
				});
				await h.append("acme", "web", noted(data));
				const [before] = await collectStream(h.lifecycle.store, "web");
				expect(before?.data).toEqual(data);
				await h.append("acme", "web", subjectErasureRequested({ subject }));
				await h.lifecycle.processErasures();
				const [after] = await collectStream(h.lifecycle.store, "web");
				expect(JSON.stringify(after?.data)).not.toContain(`"${secret}"`);
			}
		},
	);

	it("counts again for a later request, and claims nothing it could not count", async () => {
		const h = harness();
		await h.append("acme", "web", noted({}), ALICE);
		await requestErasure(h);
		const first = await h.lifecycle.processErasures();
		expect(first.subjects.every(subjectErasureComplete)).toBe(true);
		await h.append("acme", "web", noted({ requestedBy: "user:alice" }));
		const beforeRequest = h.journal.backup().slice(0, 1);
		await requestErasure(h);
		const second = await h.lifecycle.processErasures();
		expect(second.subjects).toMatchObject([{ residualEvents: 1 }]);

		h.journal.restore(beforeRequest);
		await h.lifecycle.reconcile();
		const [receipt] = await collectStream(
			h.lifecycle.store,
			tenantLifecycleStream("acme"),
		);
		expect(receipt?.type).toBe("subject.Erased");
		expect(receipt?.data).not.toHaveProperty("residualEvents");
	});

	it("keeps erasing for other tenants when one tenant's key is lost", async () => {
		const h = harness();
		const empty = h.keys.backup();
		await requestErasure(h, "globex");
		h.keys.restore(empty);
		await h.append("acme", "web", noted({}), ALICE);
		await requestErasure(h);
		expect(await h.lifecycle.processErasures()).toMatchObject({
			subjects: [{ tenant: "acme" }],
			failures: [{ tenant: "globex" }],
		});
		await expect(
			h.lifecycle.store.append("other", [noted({})], {
				expectedSeq: 0,
				tenant: "globex",
				actor: YARD,
			}),
		).rejects.toMatchObject({ code: "key-missing" });
	});

	it("does not destroy a key for a request that no tenant key sealed", async () => {
		const h = harness();
		await h.append("acme", "web", noted({}), ALICE);
		await h.journal.journal.append(
			"forged",
			[subjectErasureRequested({ subject: "user:alice" })],
			{ expectedSeq: 0, tenant: "acme", actor: YARD },
		);
		expect(await h.lifecycle.processErasures()).toMatchObject({
			subjects: [],
			failures: [{ tenant: "acme" }],
		});
		const [event] = await collectStream(h.lifecycle.store, "web");
		expect(event?.actor).toEqual(ALICE);
	});

	it("still takes a person's request after the tenant closes", async () => {
		const h = harness();
		await h.append("acme", "web", noted({}), ALICE);
		await h.lifecycle.close("acme");
		await requestErasure(h);
		const { subjects } = await h.lifecycle.processErasures();
		expect(subjects.every(subjectErasureComplete)).toBe(true);
	});
});

describe("tenant closure and erasure", () => {
	it("accepts no export evidence that a tenant wrote or that names another tenant", async () => {
		const h = harness();
		const digest = `sha256:${"0".repeat(64)}`;
		const forged: EventInput = {
			type: "tenant.Exported",
			data: {
				tenant: "acme",
				events: 0,
				throughPosition: "999999",
				digest,
				exportedAt: "2026-12-01T00:00:00.000Z",
			},
		};
		await h.append("acme", "web", noted({}));
		await expect(
			h.append("globex", tenantLifecycleStream("acme"), forged),
		).rejects.toMatchObject({ code: "reserved-stream" });
		await h.lifecycle.close("acme");
		await h.journal.journal.append(tenantLifecycleStream("acme"), [forged], {
			expectedSeq: 1,
			tenant: "globex",
			actor: YARD,
		});
		await expect(
			h.lifecycle.erase({
				tenant: "acme",
				confirm: "acme",
				statement: `backup:${digest}`,
			}),
		).rejects.toMatchObject({ code: "erasure-evidence-stale" });
	});

	it("does not acknowledge an append that a closure overtook", async () => {
		const base = memoryJournal();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = harness({
			journal: {
				...base.journal,
				append: async (streamId, events, scope) => {
					if (streamId === "late") {
						reached.resolve();
						await release.promise;
					}
					return base.journal.append(streamId, events, scope);
				},
			},
		});
		const late = h.append("acme", "late", noted({}));
		await reached.promise;
		await h.lifecycle.close("acme");
		release.resolve();
		await expect(late).rejects.toMatchObject({ code: "tenant-closed" });
	});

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
		expect(await collectStream(h.lifecycle.store, "deployment:acme")).toEqual(
			[],
		);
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
				tick: async () => {
					calls.push("tick");
					return { assignment: { active: writer } };
				},
				backups: async () => [],
				restore: async ({ into }) => into,
			},
			lifecycle: {
				processErasures: async () => {
					calls.push("erase");
					return NOTHING;
				},
				reconcile: async () => {
					calls.push("reconcile");
					return { closed: 0, shredded: 0, recorded: 0, ...NOTHING };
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

	it("still reports the journal's tick when erasure cannot run", async () => {
		const report = { assignment: undefined };
		const service = createTenantRecoveryService({
			journal: {
				tick: async () => report,
				backups: async () => [],
				restore: async ({ into }) => into,
			},
			lifecycle: {
				processErasures: async () => NOTHING,
				reconcile: async () => {
					throw new Error("no writer");
				},
			},
		});
		expect(await service.tick()).toEqual({
			journal: report,
			erasures: { unavailable: "no writer" },
		});
	});
});
