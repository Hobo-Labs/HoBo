import { describe, expect, it } from "vitest";
import {
	parseClaimableNeonIdentity,
	parseClaimableNeonIntent,
} from "../src/claimable-client.js";
import {
	ASSERTION,
	clientFor,
	fakeClaimableNeon,
	IDENTITY,
	intentStore,
	NOW,
	PROJECT_ID,
	REGISTRATION,
} from "./claimable-neon.js";

const REGISTER = "/v1/agent/identity";
const TOKEN = "/v1/oauth2/token";
const refused = (status: number, code: string, retryable = false) => ({
	status,
	body: { error: { code, message: "refused", retryable } },
});

describe("registering a Claimable Neon project", () => {
	it("registers once per key and adopts the recorded project after a restart", async () => {
		const neon = fakeClaimableNeon();
		const store = intentStore();
		const first = await clientFor(neon.http, { store }).register(REGISTRATION);
		const second = await clientFor(neon.http, { store }).register(REGISTRATION);
		expect(second).toEqual({ ...first, adopted: true });
		expect(neon.registrations).toBe(1);
	});

	it.each([
		["a lost answer", "lost"],
		["a server error", { status: 502, body: {} }],
		["an upstream error", refused(400, "upstream_error", true)],
		["an answer with missing fields", { status: 201, body: {} }],
	] as const)("never registers again after %s", async (_name, fault) => {
		const neon = fakeClaimableNeon();
		const store = intentStore();
		neon.fault = () => fault;
		await expect(
			clientFor(neon.http, { store }).register(REGISTRATION),
		).rejects.toThrow();
		neon.fault = undefined;
		await expect(
			clientFor(neon.http, { store }).register(REGISTRATION),
		).rejects.toMatchObject({ code: "PROVIDER_OPERATION_AMBIGUOUS" });
		expect(neon.sent("POST", REGISTER)).toBe(1);
	});

	it.each([
		["invalid_request", 400],
		["rate limited", 429],
	])("frees the key after a definite refusal: %s", async (_name, status) => {
		const neon = fakeClaimableNeon();
		const store = intentStore();
		neon.fault = () => ({ status, body: {} });
		await expect(
			clientFor(neon.http, { store }).register(REGISTRATION),
		).rejects.toThrow();
		neon.fault = undefined;
		expect(
			(await clientFor(neon.http, { store }).register(REGISTRATION)).adopted,
		).toBe(false);
	});

	it("does not register again when a project was created without Postgres", async () => {
		const neon = fakeClaimableNeon();
		const store = intentStore();
		neon.postgresGranted = false;
		await expect(
			clientFor(neon.http, { store }).register(REGISTRATION),
		).rejects.toThrow("without granting postgres");
		neon.postgresGranted = true;
		await expect(
			clientFor(neon.http, { store }).register(REGISTRATION),
		).rejects.toMatchObject({ code: "PROVIDER_OPERATION_AMBIGUOUS" });
		expect(neon.sent("POST", REGISTER)).toBe(1);
	});

	it("sends nothing for a source or key Neon would refuse", async () => {
		const neon = fakeClaimableNeon();
		for (const change of [{ source: "" }, { idempotencyKey: "short" }])
			await expect(
				clientFor(neon.http).register({ ...REGISTRATION, ...change }),
			).rejects.toMatchObject({ code: "PROVIDER_CONTRACT_CHANGED" });
		expect(neon.requests).toEqual([]);
	});
});

describe("calling a registered project", () => {
	it("reuses an access token until shortly before it expires", async () => {
		const neon = fakeClaimableNeon();
		let now = NOW;
		const client = clientFor(neon.http, { clock: () => now });
		await client.connection(IDENTITY);
		now += 860_000;
		await client.connection(IDENTITY);
		expect(neon.sent("POST", TOKEN)).toBe(1);
		now += 20_000;
		await client.connection(IDENTITY);
		expect(neon.sent("POST", TOKEN)).toBe(2);
	});

	it("exchanges the assertion again when Neon revokes the token", async () => {
		const neon = fakeClaimableNeon();
		const client = clientFor(neon.http);
		await client.handOver(IDENTITY);
		neon.continueToNeon();
		expect(await client.progress(IDENTITY)).toBe("pending");
		expect(neon.sent("POST", TOKEN)).toBe(2);
	});

	it("repeats a read only when Neon says it is retryable", async () => {
		const path = `/v1/projects/${PROJECT_ID}/credentials`;
		for (const [retryable, reads] of [
			[true, 3],
			[false, 1],
		] as const) {
			const neon = fakeClaimableNeon();
			const slept: number[] = [];
			neon.fault = (request) =>
				request.url.endsWith("/credentials")
					? refused(503, "upstream_error", retryable)
					: undefined;
			await expect(
				clientFor(neon.http, { slept }).connection(IDENTITY),
			).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
			expect(neon.sent("GET", path)).toBe(reads);
			expect(slept).toHaveLength(reads - 1);
		}
	});

	it.each([
		["a lost answer", "lost"],
		["a gateway error without Neon's body", { status: 503, body: {} }],
	] as const)("repeats a read after %s", async (_name, fault) => {
		const neon = fakeClaimableNeon();
		let faults = 1;
		neon.fault = () => (faults-- > 0 ? fault : undefined);
		expect((await clientFor(neon.http).connection(IDENTITY)).databaseUrl).toBe(
			neon.databaseUrl,
		);
	});

	it("keeps the assertion out of its errors", async () => {
		const neon = fakeClaimableNeon();
		neon.fault = () => ({
			status: 400,
			body: {
				error: {
					code: "invalid_request",
					message:
						"open https://claimable.neon.tech/claim?user_code=ABCD-2345 with eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwcm9qZWN0In0.c2lnbmF0dXJlLXZhbHVl",
					retryable: false,
				},
			},
		});
		const error = await clientFor(neon.http)
			.connection(IDENTITY)
			.catch((cause: Error) => cause);
		expect(JSON.stringify(error)).not.toMatch(/ABCD-2345|eyJ|synthetic/u);
	});
});

it("parses only complete custody records", () => {
	expect(parseClaimableNeonIntent("not json")).toBeUndefined();
	expect(
		parseClaimableNeonIntent(
			JSON.stringify({
				state: "created",
				key: "hobo:test:database",
				source: "hobo-test",
				attemptedAtMs: NOW,
				databaseId: "01999999-0000-7000-8000-000000000001",
			}),
		),
	).toBeUndefined();
	expect(() =>
		parseClaimableNeonIdentity(JSON.stringify({ assertion: ASSERTION })),
	).toThrow("custody did not return a Claimable Neon identity");
});
