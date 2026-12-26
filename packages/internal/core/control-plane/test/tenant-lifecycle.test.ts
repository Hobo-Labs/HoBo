import {
	EVENTSTORE_LIMITS,
	type EventEnvelope,
	type EventInput,
	type PrincipalRef,
	readJournal,
} from "@hobo/core";
import { isJsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import { subjectErasureRequested } from "../src/events.js";
import { collectStream } from "../src/store/index.js";
import {
	createTenantKeyWrapper,
	createTenantLifecycle,
	createTenantRecoveryService,
	subjectErasureComplete,
	type TenantErasureFailure,
	type TenantKeyStore,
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

function eraseTenant(h: ReturnType<typeof harness>, tenant: string) {
	return h.lifecycle.erase({
		tenant,
		confirm: tenant,
		statement: "waiver:asked",
	});
}

function withoutKey(
	h: ReturnType<typeof harness>,
	backup: ReturnType<ReturnType<typeof harness>["keys"]["backup"]>,
	tenant: string,
): TenantKeyStore {
	h.keys.restore(backup);
	return {
		...h.keys.keys,
		find: async (scope) => {
			const found = await h.keys.keys.find(scope);
			return scope.tenant === tenant && found?.state === "live"
				? undefined
				: found;
		},
	};
}

function failingAfterCommit(call: "find" | "closure") {
	const journal = memoryJournal();
	const { keys } = memoryKeys();
	let committed = false;
	const guard = () => {
		if (committed) throw new Error("the key store is down");
	};
	const h = harness({
		journal: {
			...journal.journal,
			append: async (...input) => {
				const result = await journal.journal.append(...input);
				committed = true;
				return result;
			},
		},
		keys: {
			...keys,
			find: async (scope) => {
				if (call === "find") guard();
				return keys.find(scope);
			},
			closure: async (tenant) => {
				if (call === "closure") guard();
				return keys.closure(tenant);
			},
		},
	});
	return { ...h, stored: () => journal.backup().length };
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
		await h.append("globex", "deployment:globex", REQUESTED);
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

describe("a tenant with more than one journal page", () => {
	it("exports, erases and counts what comes after the first page", async () => {
		const h = harness();
		const batch = EVENTSTORE_LIMITS.maxBatchEvents;
		const count = EVENTSTORE_LIMITS.maxReadPage + 1;
		for (let seq = 0; seq < count; seq += batch)
			await h.lifecycle.store.append(
				"deployment:acme",
				Array.from({ length: Math.min(batch, count - seq) }, () =>
					noted({ image: "web:1" }),
				),
				{ expectedSeq: seq, tenant: "acme", actor: YARD },
			);
		const early = await h.lifecycle.export("acme", async () => {});
		expect(early.events).toBe(count);
		await h.append("acme", "deployment:acme", noted({ by: "user:alice" }));
		await requestErasure(h);
		const report = await h.lifecycle.processErasures();
		expect(report.failures).toEqual([]);
		expect(report.subjects).toMatchObject([
			{ tenant: "acme", residualEvents: 1 },
		]);
		await h.lifecycle.close("acme");
		await expect(
			h.lifecycle.erase({
				tenant: "acme",
				confirm: "acme",
				statement: `backup:${early.digest}`,
			}),
		).rejects.toMatchObject({ code: "erasure-evidence-stale" });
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
		expect(
			await collectStream(h.lifecycle.store, "deployment:acme"),
		).toMatchObject([{ seq: 1, type: "tenant.EventErased", data: {} }]);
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

	it("refuses to close or erase a tenant it has never held", async () => {
		const h = harness();
		await h.append("acme", "deployment:acme", REQUESTED);
		await expect(h.lifecycle.close("amce")).rejects.toMatchObject({
			code: "tenant-unknown",
		});
		expect(await h.keys.keys.closure("amce")).toBeUndefined();
		await h.keys.keys.close({
			tenant: "amce",
			closedAt: "2026-12-01T00:00:00.000Z",
		});
		await expect(eraseTenant(h, "amce")).rejects.toMatchObject({
			code: "tenant-unknown",
		});
		await h.lifecycle.close("acme");
		const receipt = await eraseTenant(h, "acme");
		expect(tenantErasureComplete(receipt)).toBe(true);
		expect(await eraseTenant(h, "acme")).toEqual(receipt);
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

describe("what an erasure leaves for everybody else", () => {
	it("keeps positions and sequences, so paged readers reach later tenants", async () => {
		const h = harness();
		for (const n of [1, 2, 3, 4]) await h.append("acme", "web", noted({ n }));
		await h.append("globex", "api", noted({ n: 5 }));
		await h.lifecycle.close("acme");
		await eraseTenant(h, "acme");
		const seen: string[] = [];
		for await (const { event } of readJournal(h.lifecycle.store, {}))
			seen.push(event.tenant);
		expect(seen).toContain("globex");
		const erased = await collectStream(h.lifecycle.store, "web");
		expect(erased.at(-1)?.seq).toBe(4);
		expect(JSON.stringify(erased)).not.toContain('"n"');
		const reused = await h.append("globex", "web", noted({ n: 6 }));
		expect(reused.appended).toMatchObject([{ seq: 5, data: { n: 6 } }]);
		await expect(
			h.lifecycle.export("acme", async () => {}),
		).rejects.toMatchObject({ code: "tenant-closed" });
	});

	it("still records receipts when a lifecycle stream holds an event nobody can open", async () => {
		const h = harness();
		await h.append("acme", "web", REQUESTED, ALICE);
		await h.lifecycle.close("acme");
		await h.journal.journal.append(
			tenantLifecycleStream("acme"),
			[
				{
					type: "deployment.Noted",
					data: {
						sealed: "hobo.sealed-event/v1",
						key: "a".repeat(32),
						body: "A".repeat(40),
					},
				},
			],
			{ expectedSeq: 1, tenant: "globex", actor: YARD },
		);
		expect(await eraseTenant(h, "acme")).toMatchObject({ unsealedEvents: 0 });
		expect(await h.lifecycle.reconcile()).toMatchObject({ failures: [] });
	});

	it("reconciles the other tenants when one key store row is unusable", async () => {
		const h = harness();
		await h.append("acme", "deployment:acme", REQUESTED);
		await h.lifecycle.close("acme");
		await h.keys.keys.close({ tenant: "globex", closedAt: "yesterday" });
		await h.keys.keys.close({
			tenant: "zenith",
			closedAt: "2026-12-01T00:00:00Z",
		});
		expect(await h.lifecycle.reconcile()).toMatchObject({
			recorded: 1,
			failures: [{ tenant: "globex" }],
		});
	});
});

describe("restored key stores", () => {
	it("never gives a person a second key", async () => {
		const h = harness();
		await h.append("acme", "web", noted({}));
		const early = h.keys.backup();
		await h.append("acme", "web", REQUESTED, ALICE);
		const complete = h.keys.backup();
		h.keys.restore(early);
		await expect(
			h.append("acme", "api", REQUESTED, ALICE),
		).rejects.toMatchObject({ code: "key-missing" });
		await h.append("acme", "api", noted({}), { kind: "user", id: "user:bob" });
		h.keys.restore(complete);
		const [, event] = await collectStream(h.lifecycle.store, "web");
		expect(event?.actor).toEqual(ALICE);
	});

	it("holds the operator's key in every backup that holds a tenant's key", async () => {
		const h = harness();
		await h.append("acme", "web", REQUESTED, ALICE);
		const early = h.keys.backup();
		await requestErasure(h);
		await h.lifecycle.processErasures();
		h.keys.restore(early);
		expect(await h.lifecycle.reconcile()).toMatchObject({
			shredded: 1,
			failures: [],
		});
		const [event] = await collectStream(h.lifecycle.store, "web");
		expect(JSON.stringify(event)).not.toContain("alice");
	});

	it("repeats every request under a new operator when the old operator's key is gone", async () => {
		const h = harness();
		await h.append("acme", "web", REQUESTED, ALICE);
		await requestErasure(h);
		const early = h.keys.backup();
		await h.lifecycle.processErasures();
		const successor = createTenantLifecycle({
			journal: h.journal.journal,
			keys: withoutKey(h, early, "operator"),
			wrapper: createTenantKeyWrapper(new Uint8Array(32).fill(7)),
			operator: { tenant: "operator-2", actor: YARD },
			clock: { now: () => "2026-12-03T00:00:00.000Z" },
		});
		expect(await successor.reconcile()).toMatchObject({
			subjects: [{ tenant: "acme", residualEvents: 0 }],
			failures: [],
		});
		const [event] = await collectStream(successor.store, "web");
		expect(JSON.stringify(event)).not.toContain("alice");

		const everything = async () => {
			for await (const { event: read } of readJournal(successor.store, {}))
				expect(read.tenant).not.toBe("");
		};
		await expect(everything()).rejects.toMatchObject({ code: "key-missing" });
		await successor.close("operator");
		await successor.erase({
			tenant: "operator",
			confirm: "operator",
			statement: "waiver:the key is lost",
		});
		await everything();
		expect(await successor.reconcile()).toMatchObject({ failures: [] });
	});

	it("notices a restored journal without being told", async () => {
		const h = harness();
		await h.append("acme", "a", noted({}));
		const keys = h.keys.backup();
		const early = h.journal.backup();
		await h.append("acme", "b", REQUESTED, ALICE);
		h.journal.restore(early);
		h.keys.restore(keys);
		await h.append("acme", "c", REQUESTED, ALICE);
		h.keys.restore(keys);
		await expect(h.append("acme", "d", noted({}), ALICE)).rejects.toMatchObject(
			{ code: "key-missing" },
		);
	});
});

describe("appends that the key store fails after the commit", () => {
	it("returns the stored event without another key lookup", async () => {
		const h = failingAfterCommit("find");
		const result = await h.append("acme", "web", REQUESTED, ALICE);
		expect(result.appended).toMatchObject([REQUESTED]);
	});

	it("says so when a replayed event in the batch cannot be opened", async () => {
		const h = harness();
		await h.append("acme", "web", REQUESTED, ALICE);
		let committed = false;
		const other = createTenantLifecycle({
			journal: {
				...h.journal.journal,
				append: async (...input) => {
					const result = await h.journal.journal.append(...input);
					committed = true;
					return result;
				},
			},
			keys: {
				...h.keys.keys,
				find: async (scope) => {
					if (committed) throw new Error("the key store is down");
					return h.keys.keys.find(scope);
				},
			},
			wrapper: createTenantKeyWrapper(new Uint8Array(32).fill(7)),
			operator: { tenant: "operator", actor: YARD },
			clock: { now: () => "2026-12-02T00:00:00.000Z" },
		});
		await expect(
			other.store.append("web", [REQUESTED, noted({ n: 1 })], {
				expectedSeq: 1,
				tenant: "acme",
				actor: YARD,
			}),
		).rejects.toMatchObject({ code: "append-unconfirmed" });
		expect(h.journal.backup()).toHaveLength(2);
	});

	it("says that the outcome is unconfirmed when the closure cannot be read", async () => {
		const h = failingAfterCommit("closure");
		await expect(
			h.append("acme", "web", REQUESTED, ALICE),
		).rejects.toMatchObject({ code: "append-unconfirmed" });
		expect(h.stored()).toBe(1);
	});
});

describe("erasure requests about somebody else", () => {
	it("erases and counts the requester's own data in them", async () => {
		const request = subjectErasureRequested({
			subject: "user:bob",
			reason: "asked by user:alice, a@example.test",
		});
		const plain = harness();
		await plain.append("acme", "web", request, ALICE);
		await requestErasure(plain);
		const counted = (await plain.lifecycle.processErasures()).subjects;
		expect(counted.map(({ residualEvents }) => residualEvents)).toEqual([0, 1]);

		const declared = harness({
			personalData: ({ data }) =>
				isJsonObject(data) && data.reason !== undefined
					? [{ subject: "user:alice", path: ["reason"] }]
					: [],
		});
		await declared.append("acme", "web", request, ALICE);
		await requestErasure(declared);
		const { subjects } = await declared.lifecycle.processErasures();
		expect(subjects.map(({ residualEvents }) => residualEvents)).toEqual([
			0, 0,
		]);
		const [event] = await collectStream(declared.lifecycle.store, "web");
		expect(JSON.stringify(event)).not.toContain("a@example.test");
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

	it("repeats a receipt it could not read until a reconcile clears it", async () => {
		const request = {
			tenant: "acme",
			source: "request",
			eventId: "r",
		} as const;
		const receipt = {
			tenant: "acme",
			source: "receipt",
			eventId: "e",
		} as const;
		let failures: TenantErasureFailure[] = [
			{ ...request, reason: "not sealed" },
			{ ...receipt, reason: "damaged" },
		];
		let writer = "a";
		const service = createTenantRecoveryService({
			journal: {
				tick: async () => ({ assignment: { active: writer } }),
				backups: async () => [],
				restore: async ({ into }) => into,
			},
			lifecycle: {
				processErasures: async () => NOTHING,
				reconcile: async () => ({
					closed: 0,
					shredded: 0,
					recorded: 0,
					subjects: [],
					failures,
				}),
			},
		});
		await service.tick();
		for (const _ of [1, 2])
			expect((await service.tick()).erasures).toMatchObject({
				failures: [receipt],
			});
		failures = [];
		writer = "b";
		await service.tick();
		expect((await service.tick()).erasures).toEqual(NOTHING);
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
