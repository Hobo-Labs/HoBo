import { randomUUID } from "node:crypto";
import type { AsyncActorLease } from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createDaprActorJournal,
	type DaprFetch,
	DaprLeaseConflictError,
	DaprRevisionConflictError,
	DaprStaleFenceError,
	DaprStateError,
	parseDaprRuntimeConfig,
} from "../src/index.js";
import {
	type DaprDeployment,
	daprBinariesFromEnv,
	startDaprDeployment,
} from "./support/dapr-deployment.js";

const binaries = daprBinariesFromEnv();
let deployment: DaprDeployment;

function open() {
	const requests: string[] = [];
	let lost: "request" | "reply" | "body" | undefined;
	let interrupt: (() => Promise<void>) | undefined;
	let now = 1_000;
	const createJournal = (campId = "prod", replacement?: DaprFetch) =>
		createDaprActorJournal({
			config: parseDaprRuntimeConfig({
				tenantId: "acme",
				campId,
				httpEndpoint: deployment.httpEndpoint,
			}),
			stateStoreName: deployment.stateStoreName,
			leaseTtlMs: 1_000,
			nowMs: () => now,
			fetch:
				replacement ??
				(async (url, init) => {
					requests.push(`${init.method} ${new URL(url).pathname}`);
					const losing = init.method === "POST" ? lost : undefined;
					if (init.method === "POST") {
						lost = undefined;
						const run = interrupt;
						interrupt = undefined;
						await run?.();
					}
					if (losing === "request") throw new Error("connection refused");
					const response = await fetch(
						url,
						losing === "body" ? { ...init, body: "{" } : init,
					);
					if (losing === "reply") throw new Error("connection reset");
					return response;
				}),
		});
	return {
		key: `Cart/${randomUUID()}`,
		requests,
		journal: createJournal(),
		other: createJournal(),
		createJournal,
		beforeNextWrite(action: () => Promise<void>) {
			interrupt = action;
		},
		loseNext(part: "request" | "reply" | "body") {
			lost = part;
		},
		advance(ms: number) {
			now += ms;
		},
	};
}

async function overwriteState(key: string, value: JsonValue): Promise<void> {
	const store = `${deployment.httpEndpoint}/v1.0/state/${deployment.stateStoreName}`;
	const current = await fetch(`${store}/${encodeURIComponent(key)}`);
	const etag = current.headers.get("etag");
	const response = await fetch(store, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify([{ key, value, etag }]),
	});
	expect(response.status).toBe(204);
}

const stateKey = (key: string, suffix: string) =>
	`hobo-actor:acme:prod:${encodeURIComponent(key)}:${suffix}`;

const added = (eventId: string, expectedRevision: number) => ({
	eventId,
	expectedRevision,
	event: { type: "added", eventId },
});

describe.skipIf(binaries === undefined)("the Dapr actor journal", () => {
	beforeAll(async () => {
		if (binaries !== undefined)
			deployment = await startDaprDeployment(binaries, 1_000);
	}, 60_000);
	afterAll(() => deployment?.stop());

	describe("a Dapr actor lease", () => {
		it("excludes another journal until it is released or expires", async () => {
			const { key, journal, other, advance } = open();
			const first = await journal.acquire(key, { holderId: "a" });
			expect(first).toMatchObject({
				key,
				holderId: "a",
				fenceToken: 1n,
				expiresAt: new Date(2_000).toISOString(),
			});
			await expect(other.acquire(key, { holderId: "b" })).rejects.toThrow(
				DaprLeaseConflictError,
			);
			await first.release();
			await expect(first.revalidate()).rejects.toThrow(DaprStaleFenceError);
			const second = await other.acquire(key, { holderId: "b" });
			await first.release();
			await second.revalidate();
			advance(1_000);
			await expect(second.revalidate()).rejects.toThrow(/expired/u);
			expect((await journal.acquire(key, { holderId: "a" })).fenceToken).toBe(
				3n,
			);
		});

		it("is granted when only the reply to the write was lost", async () => {
			const { key, loseNext, journal, other } = open();
			loseNext("reply");
			const lease = await journal.acquire(key, { holderId: "a" });
			await lease.revalidate();
			await expect(other.acquire(key, { holderId: "b" })).rejects.toThrow(
				DaprLeaseConflictError,
			);
		});

		it("has an unknown outcome when the write cannot be found", async () => {
			const { key, loseNext, journal } = open();
			loseNext("request");
			await expect(
				journal.acquire(key, { holderId: "a" }),
			).rejects.toMatchObject({
				name: "DaprStateError",
				operation: "acquire",
				requiresReconciliation: true,
			});
		});

		it("reports a release only when the store shows it", async () => {
			const { key, loseNext, journal } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			loseNext("request");
			await expect(lease.release()).rejects.toThrow(DaprStateError);
			await lease.revalidate();
			loseNext("reply");
			await lease.release();
			await expect(lease.revalidate()).rejects.toThrow(DaprStaleFenceError);
		});

		it("is released even when an append moves the head first", async () => {
			const { key, journal, other, beforeNextWrite } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			beforeNextWrite(async () => {
				await journal.append(key, lease, added("e1", 0));
			});
			await lease.release();
			await other.acquire(key, { holderId: "b" });
			expect((await other.read(key)).revision).toBe(1);
		});

		it("belongs to one camp", async () => {
			const { key, journal, createJournal } = open();
			await journal.acquire(key, { holderId: "a" });
			await createJournal("staging").acquire(key, { holderId: "b" });
		});

		it("accepts a clock with fractional milliseconds", async () => {
			const { key, journal, advance } = open();
			advance(0.5);
			await (await journal.acquire(key, { holderId: "a" })).revalidate();
		});

		it("cannot be used by a journal that did not grant it", async () => {
			const { key, journal, other } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			const copy: AsyncActorLease = { ...lease };
			await expect(other.append(key, lease, added("e1", 0))).rejects.toThrow(
				DaprStaleFenceError,
			);
			await expect(journal.append(key, copy, added("e1", 0))).rejects.toThrow(
				DaprStaleFenceError,
			);
			await expect(
				journal.append(`${key}-other`, lease, added("e1", 0)),
			).rejects.toThrow(DaprStaleFenceError);
		});
	});

	describe("a Dapr actor append", () => {
		it("commits with one conditional write and no transaction", async () => {
			const { key, requests, journal } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			requests.length = 0;
			expect(await journal.append(key, lease, added("e1", 0))).toEqual({
				revision: 1,
				duplicate: false,
			});
			expect(requests.filter((line) => line.startsWith("POST"))).toEqual([
				`POST /v1.0/state/${deployment.stateStoreName}`,
			]);
			expect(await journal.read(key)).toEqual({
				revision: 1,
				events: [{ eventId: "e1", event: { type: "added", eventId: "e1" } }],
			});
		});

		it("leaves nothing behind when a newer holder wins the race", async () => {
			const { key, journal, other, advance, beforeNextWrite } = open();
			const stale = await journal.acquire(key, { holderId: "a" });
			beforeNextWrite(async () => {
				advance(1_000);
				const lease = await other.acquire(key, { holderId: "b" });
				await other.append(key, lease, added("winner", 0));
				await other.append(key, lease, added("next", 1));
			});
			await expect(
				journal.append(key, stale, added("stale", 0)),
			).rejects.toThrow(DaprStaleFenceError);
			expect(
				(await journal.read(key)).events.map(({ eventId }) => eventId),
			).toEqual(["winner", "next"]);
		});

		it("acknowledges only one of two appends at the same revision", async () => {
			const { key, journal, beforeNextWrite } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			beforeNextWrite(async () => {
				await journal.append(key, lease, added("first", 0));
			});
			await expect(
				journal.append(key, lease, added("second", 0)),
			).rejects.toThrow(DaprRevisionConflictError);
			expect(
				(await journal.read(key)).events.map(({ eventId }) => eventId),
			).toEqual(["first"]);
		});

		it("stays unknown when the lease expires before the outcome is read", async () => {
			const { key, journal, loseNext, beforeNextWrite, advance } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			loseNext("request");
			beforeNextWrite(async () => advance(1_000));
			await expect(
				journal.append(key, lease, added("e1", 0)),
			).rejects.toMatchObject({
				operation: "append",
				requiresReconciliation: true,
			});
		});

		it("refuses text the sidecar would change", async () => {
			const { key, journal } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			for (const text of ["\ud83d", "\\\ud83d"])
				await expect(
					journal.append(key, lease, {
						...added("e1", 0),
						event: { type: "added", text },
					}),
				).rejects.toThrow(/well-formed/u);
			const text = "\\ud83d <&> \u2028 😀";
			const input = { ...added("e1", 0), event: { type: "added", text } };
			await journal.append(key, lease, input);
			expect(await journal.append(key, lease, input)).toMatchObject({
				duplicate: true,
			});
		});

		it("reports a definite failure when the sidecar refuses the request", async () => {
			const { key, journal, loseNext } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			loseNext("body");
			await expect(
				journal.append(key, lease, added("e1", 0)),
			).rejects.toMatchObject({
				operation: "append",
				requiresReconciliation: false,
			});
			await journal.append(key, lease, added("e1", 0));
		});

		it("bounds what the head has to carry", async () => {
			const { key, journal, other } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			const sized = (length: number) => ({
				...added("e1", 0),
				event: { type: "added", text: "é".repeat(length / 2) },
			});
			await expect(
				journal.append(key, lease, sized(1_048_576)),
			).rejects.toThrow(RangeError);
			await journal.append(key, lease, sized(1_048_000));
			await lease.release();
			await expect(
				other.acquire(key, { holderId: "b".repeat(513) }),
			).rejects.toThrow(RangeError);
			await other.acquire(key, { holderId: "b".repeat(512) });
		});

		it("succeeds once when only the reply was lost", async () => {
			const { key, loseNext, journal } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			loseNext("reply");
			expect(await journal.append(key, lease, added("e1", 0))).toEqual({
				revision: 1,
				duplicate: false,
			});
			expect((await journal.read(key)).events).toHaveLength(1);
		});

		it("can be repeated after an unknown outcome, even once fenced", async () => {
			const { key, loseNext, journal, other, advance } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			loseNext("request");
			await expect(
				journal.append(key, lease, added("e1", 0)),
			).rejects.toMatchObject({
				operation: "append",
				requiresReconciliation: true,
			});
			await journal.append(key, lease, added("e1", 0));
			advance(1_000);
			await other.acquire(key, { holderId: "b" });
			expect(await journal.append(key, lease, added("e1", 0))).toEqual({
				revision: 1,
				duplicate: true,
			});
			await expect(journal.append(key, lease, added("e2", 1))).rejects.toThrow(
				DaprStaleFenceError,
			);
		});

		it("refuses a wrong revision and a reused event id", async () => {
			const { key, journal } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			await journal.append(key, lease, added("e1", 0));
			for (const input of [
				added("e2", 0),
				added("e2", 2),
				{ ...added("e1", 0), event: { type: "removed" } },
			])
				await expect(journal.append(key, lease, input)).rejects.toThrow(
					DaprRevisionConflictError,
				);
			expect((await journal.read(key)).revision).toBe(1);
		});
	});

	describe("reading a Dapr actor journal", () => {
		it("pages in order and keeps similar keys apart", async () => {
			const { key: base, journal } = open();
			const keys = [
				base,
				encodeURIComponent(base),
				`${base}:event:1`,
				`${base}||1`,
				`${base} é?#%`,
			];
			for (const key of keys) {
				const lease = await journal.acquire(key, { holderId: "a" });
				for (const revision of [0, 1, 2])
					await journal.append(
						key,
						lease,
						added(`${key}-${revision}`, revision),
					);
			}
			for (const key of keys) {
				const page = await journal.read(key, { afterRevision: 1, limit: 1 });
				expect(page.revision).toBe(3);
				expect(page.events.map(({ eventId }) => eventId)).toEqual([`${key}-1`]);
			}
			expect(await journal.read(`Cart/${randomUUID()}`)).toEqual({
				revision: 0,
				events: [],
			});
		});

		it("fails rather than skipping a missing event or a corrupt head", async () => {
			const { key, journal } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			await journal.append(key, lease, added("e1", 0));
			await overwriteState(stateKey(key, "head"), {
				epoch: 1,
				revision: 2,
				holderId: "a",
				grantId: "g",
				expiresAtMs: 0,
				latest: { eventId: "e2", event: { type: "added" } },
			});
			await expect(journal.read(key)).rejects.toThrow(DaprStateError);
			await overwriteState(stateKey(key, "head"), { epoch: 0 });
			await expect(journal.read(key)).rejects.toThrow(/journal head/u);
			await expect(
				journal.acquire(key, { holderId: "a" }),
			).rejects.toMatchObject({
				operation: "acquire",
				requiresReconciliation: false,
			});
		});

		it("reads an archived event again when the bulk reply omits it", async () => {
			const { key, journal, createJournal } = open();
			const lease = await journal.acquire(key, { holderId: "a" });
			for (const revision of [0, 1, 2])
				await journal.append(key, lease, added(`e${revision}`, revision));
			const stored = await journal.read(key);
			const partial = createJournal("prod", async (url, init) => {
				const response = await fetch(url, init);
				return url.endsWith("/bulk") ? Response.json([]) : response;
			});
			expect(await partial.read(key)).toEqual(stored);
			await overwriteState(stateKey(key, "event:2"), { eventId: "" });
			await expect(journal.read(key)).rejects.toThrow(DaprStateError);
		});

		it("refuses a page beyond its limit", async () => {
			await expect(
				open().journal.read("Cart/1", { limit: 101 }),
			).rejects.toThrow(RangeError);
		});
	});
});
