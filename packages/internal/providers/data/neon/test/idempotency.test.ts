import { afterEach, describe, expect, it } from "vitest";
import { serializeNeonIdentity } from "../src/api.js";
import {
	createInMemoryIdempotencyStore,
	createNeonClient,
	type IdempotencyRecord,
} from "../src/client.js";
import type { NeonProviderError } from "../src/errors.js";
import {
	createStubTransport,
	FIXTURE_IDENTITY,
	FIXTURE_NOW_MS,
	fixedClock,
	neonApi,
	recordedBody,
	verifyNeonApisHonouredPact,
} from "./harness.js";

afterEach(verifyNeonApisHonouredPact);

const KEY = "hobo:resource:demo-db:0001";

describe("create idempotency and adoption", () => {
	it("claims a create intent atomically across concurrent clients sharing the store", async () => {
		const store = createInMemoryIdempotencyStore();
		const api = neonApi();
		const clients = [0, 1].map(() =>
			createNeonClient({
				transport: api.transport,
				store,
				clock: fixedClock(FIXTURE_NOW_MS),
			}),
		);
		const results = await Promise.allSettled(
			clients.map((client) =>
				client.createDatabase({ ref: "hobo-test", idempotencyKey: KEY }),
			),
		);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(api.creates).toHaveLength(1);
	});
	it("creates once and records the identity that can adopt it", async () => {
		const api = neonApi();
		const store = createInMemoryIdempotencyStore();
		const client = createNeonClient({
			transport: api.transport,
			store,
			clock: fixedClock(FIXTURE_NOW_MS),
		});

		const outcome = await client.createDatabase({
			ref: "hobo-test",
			idempotencyKey: KEY,
		});

		expect(outcome.adopted).toBe(false);
		expect(outcome.identity).toEqual(FIXTURE_IDENTITY);
		expect(await store.get(KEY)).toMatchObject({
			state: "created",
			identity: serializeNeonIdentity(FIXTURE_IDENTITY),
		});
		expect(api.creates).toHaveLength(1);
	});

	it("adopts an existing database instead of creating a second one", async () => {
		const seeded: IdempotencyRecord = {
			key: KEY,
			state: "created",
			ref: "hobo-test",
			attemptedAtMs: FIXTURE_NOW_MS - 1000,
			identity: serializeNeonIdentity(FIXTURE_IDENTITY),
		};
		const api = neonApi({ state: "pending" });
		const client = createNeonClient({
			transport: api.transport,
			store: createInMemoryIdempotencyStore([seeded]),
			clock: fixedClock(FIXTURE_NOW_MS),
		});

		const outcome = await client.createDatabase({
			ref: "hobo-test",
			idempotencyKey: KEY,
		});

		expect(outcome.adopted).toBe(true);
		expect(outcome.response.status).toBe("pending");
		expect(api.creates).toHaveLength(0);
		expect(api.gets).toHaveLength(2);
	});

	it("after an ambiguous timeout, a retry observes rather than creating a duplicate", async () => {
		const store = createInMemoryIdempotencyStore();
		const firstAttempt = createNeonClient({
			transport: neonApi({ faults: [{ at: 0, fault: "timeout" }] }).transport,
			store,
			clock: fixedClock(FIXTURE_NOW_MS),
		});

		await expect(
			firstAttempt.createDatabase({ ref: "hobo-test", idempotencyKey: KEY }),
		).rejects.toMatchObject({ code: "PROVIDER_OPERATION_AMBIGUOUS" });
		expect((await store.get(KEY))?.state).toBe("in-flight");

		const retryApi = neonApi();
		const retry = createNeonClient({
			transport: retryApi.transport,
			store,
			clock: fixedClock(FIXTURE_NOW_MS + 5000),
		});
		let code: string | undefined;
		try {
			await retry.createDatabase({ ref: "hobo-test", idempotencyKey: KEY });
		} catch (error) {
			code = (error as NeonProviderError).code;
		}
		expect(code).toBe("PROVIDER_OPERATION_AMBIGUOUS");
		expect(retryApi.requests).toHaveLength(0);

		await store.put({
			key: KEY,
			state: "created",
			ref: "hobo-test",
			attemptedAtMs: FIXTURE_NOW_MS,
			identity: serializeNeonIdentity(FIXTURE_IDENTITY),
		});
		const adoptApi = neonApi();
		const adopt = createNeonClient({
			transport: adoptApi.transport,
			store,
			clock: fixedClock(FIXTURE_NOW_MS + 6000),
		});
		const outcome = await adopt.createDatabase({
			ref: "hobo-test",
			idempotencyKey: KEY,
		});
		expect(outcome.adopted).toBe(true);
		expect(outcome.response.status).toBe("unclaimed");
		expect(adoptApi.creates).toHaveLength(0);
		expect(adoptApi.gets).toHaveLength(1);
	});

	it("keeps a created project when its first read fails, and adopts it next time", async () => {
		const store = createInMemoryIdempotencyStore();
		const api = neonApi({ faults: [{ at: 1, fault: "server-error" }] });
		const client = createNeonClient({
			transport: api.transport,
			store,
			clock: fixedClock(FIXTURE_NOW_MS),
			maxReadAttempts: 1,
		});
		const input = { ref: "hobo-test", idempotencyKey: KEY };
		await expect(client.createDatabase(input)).rejects.toThrow();
		expect((await store.get(KEY))?.state).toBe("created");
		expect((await client.createDatabase(input)).adopted).toBe(true);
		expect(api.creates).toHaveLength(1);
	});

	it("refuses a project without Postgres but remembers it", async () => {
		const store = createInMemoryIdempotencyStore();
		const client = createNeonClient({
			transport: createStubTransport([
				{
					status: 201,
					body: recordedBody("registered").replace(
						'"granted":true',
						'"granted":false',
					),
				},
			]),
			store,
			clock: fixedClock(FIXTURE_NOW_MS),
		});
		await expect(
			client.createDatabase({ ref: "hobo-test", idempotencyKey: KEY }),
		).rejects.toMatchObject({ code: "PROVIDER_CONTRACT_CHANGED" });
		expect((await store.get(KEY))?.state).toBe("created");
	});

	it("does not retry a refusal that Neon marks as not retryable", async () => {
		const api = neonApi({ state: "identity-dead" });
		const client = createNeonClient({
			transport: api.transport,
			store: createInMemoryIdempotencyStore(),
			clock: fixedClock(FIXTURE_NOW_MS),
		});
		await expect(client.getDatabase(FIXTURE_IDENTITY)).rejects.toMatchObject({
			code: "CLAIM_NOT_VERIFIED",
			message: expect.stringContaining("the Neon organization that owns it"),
		});
		expect(api.requests).toHaveLength(1);
	});

	it("treats a 5xx on create as ambiguous and leaves the key unresolved", async () => {
		const store = createInMemoryIdempotencyStore();
		const client = createNeonClient({
			transport: neonApi({ state: "create-fails" }).transport,
			store,
			clock: fixedClock(FIXTURE_NOW_MS),
		});
		await expect(
			client.createDatabase({ ref: "hobo-test", idempotencyKey: KEY }),
		).rejects.toMatchObject({ code: "PROVIDER_OPERATION_AMBIGUOUS" });
		expect((await store.get(KEY))?.state).toBe("in-flight");
	});

	it("releases the key on a 429 so a later attempt may create", async () => {
		const store = createInMemoryIdempotencyStore();
		const client = createNeonClient({
			transport: neonApi({ faults: [{ at: 0, fault: "rate-limited" }] })
				.transport,
			store,
			clock: fixedClock(FIXTURE_NOW_MS),
		});
		await expect(
			client.createDatabase({ ref: "hobo-test", idempotencyKey: KEY }),
		).rejects.toMatchObject({
			code: "PROVIDER_RATE_LIMITED",
			retryAfterMs: 1_000,
		});
		expect((await store.get(KEY))?.state).toBe("failed");
	});

	it("retries a read on a retryable status with bounded attempts", async () => {
		const slept: number[] = [];
		const api = neonApi({ faults: [{ at: 0, fault: "server-error" }] });
		const client = createNeonClient({
			transport: api.transport,
			store: createInMemoryIdempotencyStore(),
			clock: fixedClock(FIXTURE_NOW_MS),
			sleep: async (ms) => {
				slept.push(ms);
			},
		});
		const response = await client.getDatabase(FIXTURE_IDENTITY);
		expect(response.projectId).toBe(FIXTURE_IDENTITY.projectId);
		expect(slept).toEqual([250]);
		expect(api.requests).toHaveLength(3);
	});

	it("refuses a project id that is not a plain identifier before building a request path", async () => {
		const api = neonApi();
		const client = createNeonClient({
			transport: api.transport,
			store: createInMemoryIdempotencyStore(),
			clock: fixedClock(FIXTURE_NOW_MS),
		});
		await expect(
			client.getDatabase({ ...FIXTURE_IDENTITY, projectId: "../../admin" }),
		).rejects.toThrowError(/plain identifier/u);
		expect(api.requests).toHaveLength(0);
	});
});

describe("seeding the in-memory store", () => {
	it("refuses two records for one key instead of keeping the last", () => {
		const created: IdempotencyRecord = {
			key: KEY,
			state: "created",
			ref: "hobo",
			attemptedAtMs: FIXTURE_NOW_MS,
			identity: serializeNeonIdentity(FIXTURE_IDENTITY),
		};
		expect(() =>
			createInMemoryIdempotencyStore([
				created,
				{ ...created, state: "failed" },
			]),
		).toThrow(
			expect.objectContaining({ name: "DuplicateKeyConflict", key: KEY }),
		);
	});
});
