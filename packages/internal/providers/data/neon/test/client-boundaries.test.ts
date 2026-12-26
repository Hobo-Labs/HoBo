import { afterEach, describe, expect, it } from "vitest";
import {
	createInMemoryIdempotencyStore,
	createNeonClient,
} from "../src/client.js";
import {
	createStubTransport,
	FIXTURE_IDENTITY,
	FIXTURE_NOW_MS,
	neonApi,
	recordedBody,
	verifyNeonApisHonouredPact,
} from "./harness.js";

afterEach(verifyNeonApisHonouredPact);

describe("Neon native identity and cache boundaries", () => {
	it("rejects a successful GET belonging to a different project", async () => {
		const foreign = "loud-sun-87654321";
		const transport = createStubTransport([
			{ status: 200, body: recordedBody("token") },
			{
				status: 200,
				body: recordedBody("credentials").replaceAll(
					FIXTURE_IDENTITY.projectId,
					foreign,
				),
			},
		]);
		const client = createNeonClient({
			transport,
			store: createInMemoryIdempotencyStore(),
			clock: () => FIXTURE_NOW_MS,
		});
		await expect(client.getDatabase(FIXTURE_IDENTITY)).rejects.toMatchObject({
			code: "PROVISIONING_CONFLICT",
			message: "provider observation returned a foreign project identity",
		});
		expect(transport.gets).toHaveLength(1);
		expect(transport.creates).toHaveLength(0);
	});
	it("requires explicit private custody for native cache keys before any provider IO", () => {
		const api = neonApi();
		const store = createInMemoryIdempotencyStore();
		Object.defineProperty(store, "visibility", { value: "public-events" });
		expect(() =>
			createNeonClient({
				transport: api.transport,
				store,
				clock: () => FIXTURE_NOW_MS,
			}),
		).toThrow("native idempotency state requires private custody");
		expect(api.requests).toHaveLength(0);
	});
});
