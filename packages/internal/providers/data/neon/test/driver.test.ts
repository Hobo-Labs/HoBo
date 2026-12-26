import { afterEach, describe, expect, it } from "vitest";
import { serializeNeonIdentity } from "../src/api.js";
import {
	createInMemoryIdempotencyStore,
	createNeonClient,
} from "../src/client.js";
import {
	createNeonClaimableDatabaseDriver,
	type NeonClaimableDatabase,
	type OwnershipProbePort,
} from "../src/driver.js";
import type { NeonProviderError } from "../src/errors.js";
import type { NeonTransport } from "../src/transport.js";
import {
	createStubCustody,
	createStubTransport,
	FIXTURE_IDENTITY,
	FIXTURE_NOW_MS,
	fixedClock,
	type NeonApiState,
	neonApi,
	recordedCreateStore,
	type StubCustody,
	verifyNeonApisHonouredPact,
} from "./harness.js";

afterEach(verifyNeonApisHonouredPact);

function buildDriver(
	options: {
		readonly state?: NeonApiState;
		readonly transport?: NeonTransport;
		readonly nowMs?: number;
		readonly probe?: OwnershipProbePort;
	} = {},
) {
	const custody = createStubCustody();
	const transport =
		options.transport ??
		neonApi(options.state === undefined ? {} : { state: options.state })
			.transport;
	const clock = fixedClock(options.nowMs ?? FIXTURE_NOW_MS);
	const client = createNeonClient({
		transport,
		store: recordedCreateStore("hobo:resource:demo-db:0001"),
		clock,
	});
	const driver = createNeonClaimableDatabaseDriver({
		client,
		custody,
		clock,
		...(options.probe !== undefined ? { probe: options.probe } : undefined),
	});
	return { driver, custody, transport };
}

async function provisionFixture(
	options: {
		readonly nowMs?: number;
		readonly probe?: OwnershipProbePort;
	} = {},
): Promise<{ record: NeonClaimableDatabase; custody: StubCustody }> {
	const { driver, custody } = buildDriver(options);
	const record = await driver.provision({
		ref: "hobo-test",
		idempotencyKey: "hobo:resource:demo-db:0001",
		resourceRef: "hobo://yard/demo/data/main",
	});
	return { record, custody };
}

describe("provision", () => {
	it("creates a project once and keeps its identity in custody", async () => {
		const api = neonApi();
		const custody = createStubCustody();
		const clock = fixedClock(FIXTURE_NOW_MS);
		const driver = createNeonClaimableDatabaseDriver({
			client: createNeonClient({
				transport: api.transport,
				store: createInMemoryIdempotencyStore(),
				clock,
			}),
			custody,
			clock,
		});
		const record = await driver.provision({
			ref: "hobo-test",
			idempotencyKey: "hobo:resource:demo-db:0001",
			resourceRef: "hobo://yard/demo/data/main",
		});
		expect(record.adopted).toBe(false);
		expect(api.creates).toHaveLength(1);
		expect((await custody.resolve(record.identity.ref)).expose()).toBe(
			serializeNeonIdentity(FIXTURE_IDENTITY),
		);
	});

	it("adopts a database that an earlier create recorded", async () => {
		const api = neonApi();
		const { driver } = buildDriver({ transport: api.transport });
		const record = await driver.provision({
			ref: "hobo-test",
			idempotencyKey: "hobo:resource:demo-db:0001",
			resourceRef: "hobo://yard/demo/data/main",
		});
		expect(record.adopted).toBe(true);
		expect(record.projectId).toBe(FIXTURE_IDENTITY.projectId);
		expect(api.creates).toEqual([]);
		expect(api.gets).toHaveLength(1);
	});

	it("deposits the connection string and lets only the locator leave", async () => {
		const { record, custody } = await provisionFixture();

		expect(custody.deposits.map((deposit) => deposit.scope.purpose)).toEqual([
			"identity-assertion",
			"connection-string-pooled",
			"connection-string-direct",
		]);
		expect(record.credentialRef).toMatch(/^hobo-secret:\/\//u);
		expect(record.directCredentialRef).toMatch(/^hobo-secret:\/\//u);

		const serialized = JSON.stringify(record);
		expect(serialized).not.toContain("postgresql://");
		expect(serialized).not.toContain("REDACTED");
		expect(serialized).not.toContain(FIXTURE_IDENTITY.identityAssertion);
		expect(serialized).not.toContain("neondb_owner");
	});

	it("publishes only non-secret endpoint metadata", async () => {
		const { record } = await provisionFixture();
		expect(record.endpoints.pooled.host).toBe(
			"ep-fake-000000-pooler.c-2.us-east-2.aws.neon.tech",
		);
		expect(record.endpoints.direct.host).toBe(
			"ep-fake-000000.c-2.us-east-2.aws.neon.tech",
		);
		expect(record.endpoints.pooled.tls).toBe(true);
		expect(record.databaseName).toBe("neondb");
	});

	it("uses the provider-reported expiry and records its source", async () => {
		const { record } = await provisionFixture();
		expect(record.expiresAtIso).toBe("2026-12-29T12:00:00.000Z");
		expect(record.expirySource).toBe("provider-reported");
	});

	it("emits a binding carrying a credential ref and both endpoints", async () => {
		const { record } = await provisionFixture();
		expect(record.binding?.bindingProfileRef).toBe("binding.postgresql/v1");
		expect(record.binding?.capabilityProfileRef).toBe("data.postgres/v1");
		expect(record.binding?.credentialRef).toBe(record.credentialRef);
		expect(
			record.binding?.endpoints.map((endpoint) => endpoint.role).sort(),
		).toEqual(["pooled", "primary"]);
		expect(JSON.stringify(record.binding)).not.toContain("postgresql://");
	});
});

describe("claim strategy", () => {
	it("scopes the claim to the resource, not the account", async () => {
		const { record } = await provisionFixture();
		expect(record.claim.strategy).toBe("resource-claim");
		expect(record.claim.boundary).toBe("resource");
		expect(record.claim.resourceKind).toBe("neon-project-database");
		expect(record.claim.atomicity).toBe("single-resource");
		expect(record.claim.state).toBe("unclaimed");
	});

	it.each([
		["pending", "claiming", false],
		["accepted", "claiming", false],
		["reconciled", "complete", true],
	] as const)(
		"reports a %s transfer as %s",
		async (state, claimState, complete) => {
			const { driver } = buildDriver({ state });
			const record = await driver.observe({
				identity: FIXTURE_IDENTITY,
				resourceRef: "hobo://yard/demo/data/main",
			});
			expect(record.providerStatus).toBe(state);
			expect(record.claim.state).toBe(claimState);
			const verification = driver.verifyClaim(record);
			expect(verification.complete).toBe(complete);
			expect(verification.blockingActions.map((action) => action.id)).toEqual(
				complete ? [] : ["neon.claim.transfer-to-account"],
			);
		},
	);

	it("issues a claim link on demand and stores it nowhere", async () => {
		const { driver, custody } = buildDriver();
		const record = await driver.provision({
			ref: "hobo-test",
			idempotencyKey: "hobo:resource:demo-db:0001",
			resourceRef: "hobo://yard/demo/data/main",
		});
		const deposits = custody.deposits.length;
		expect(await driver.issueClaimLink(record)).toMatchObject({
			claimUrl: "https://claimable.neon.tech/claim?user_code=ABCD-2345",
			expiresAtMs: FIXTURE_NOW_MS + 15 * 60_000,
		});
		expect(custody.deposits).toHaveLength(deposits);
		expect(JSON.stringify(record)).not.toContain("user_code");
	});
});

describe("observation and ownership", () => {
	it.each(["pending", "accepted", "reconciled"] as const)(
		"keeps only endpoint metadata during a %s transfer",
		async (state) => {
			const { record } = await provisionFixture();
			const { driver, custody } = buildDriver({
				state,
				probe: {
					async probe() {
						throw new Error("must not probe with a revoked credential");
					},
				},
			});
			const observed = await driver.observe({
				identity: FIXTURE_IDENTITY,
				resourceRef: record.resourceRef,
				previous: record,
			});
			expect(observed.credentialRef).toBeUndefined();
			expect(observed.directCredentialRef).toBeUndefined();
			expect(observed.binding).toBeUndefined();
			expect(observed.endpoints).toEqual(record.endpoints);
			expect(observed.databaseName).toBe(record.databaseName);
			expect(custody.deposits.map(({ scope }) => scope.purpose)).toEqual([
				"identity-assertion",
			]);
			expect((await driver.verifyOwnership(record)).verified).toBe(false);
		},
	);

	it("rejects an observation whose project identity moved", async () => {
		const { record } = await provisionFixture();
		const transport = createStubTransport([]);
		const { driver } = buildDriver({ transport });
		await expect(
			driver.observe({
				identity: { ...FIXTURE_IDENTITY, projectId: "loud-sun-87654321" },
				resourceRef: record.resourceRef,
				previous: record,
			}),
		).rejects.toMatchObject({ code: "PROVISIONING_CONFLICT" });
		expect(transport.requests).toHaveLength(0);
	});

	it("does not consider control-plane self-assertion sufficient for ownership", async () => {
		const custody = createStubCustody();
		const clock = fixedClock(FIXTURE_NOW_MS);
		const client = createNeonClient({
			transport: neonApi().transport,
			store: recordedCreateStore("hobo:resource:demo-db:0001"),
			clock,
		});
		const driver = createNeonClaimableDatabaseDriver({
			client,
			custody,
			clock,
		});
		const record = await driver.provision({
			ref: "hobo-test",
			idempotencyKey: "hobo:resource:demo-db:0001",
			resourceRef: "hobo://yard/demo/data/main",
		});

		const verification = await driver.verifyOwnership(record);
		expect(verification.verified).toBe(false);
		expect(verification.reasons.join(" ")).toMatch(/independent/u);
	});

	it("verifies ownership when an independent data-plane probe agrees", async () => {
		const custody = createStubCustody();
		const clock = fixedClock(FIXTURE_NOW_MS);
		const client = createNeonClient({
			transport: neonApi().transport,
			store: recordedCreateStore("hobo:resource:demo-db:0001"),
			clock,
		});
		const probe: OwnershipProbePort = {
			async probe() {
				return {
					currentDatabase: "neondb",
					currentUser: "neondb_owner",
					systemIdentifier: "7000000000000000000",
					observedAtMs: FIXTURE_NOW_MS,
				};
			},
		};
		const driver = createNeonClaimableDatabaseDriver({
			client,
			custody,
			clock,
			probe,
		});
		const record = await driver.provision({
			ref: "hobo-test",
			idempotencyKey: "hobo:resource:demo-db:0001",
			resourceRef: "hobo://yard/demo/data/main",
		});
		const verification = await driver.verifyOwnership(record);
		expect(verification.verified).toBe(true);
		expect(verification.signals.map((signal) => signal.id)).toEqual([
			"control-plane-reread",
			"endpoint-continuity",
			"data-plane-probe",
		]);
	});
});

describe("lease", () => {
	it("raises LEASE_EXPIRED once the provider expiry has passed", async () => {
		const nowMs = Date.parse("2026-12-30T00:00:00.000Z");
		const { record, custody } = await provisionFixture({ nowMs });
		expect(record.claim.state).toBe("expired");
		expect(record.binding).toBeUndefined();
		expect(record.credentialRef).toBeUndefined();
		expect(record.directCredentialRef).toBeUndefined();
		expect(custody.deposits.map(({ scope }) => scope.purpose)).toEqual([
			"identity-assertion",
		]);
		const { driver } = buildDriver({ nowMs });
		try {
			driver.assertLeaseLive(record);
			expect.unreachable("an expired lease must throw");
		} catch (error) {
			// SAFETY: value was established by the surrounding parse or typed constructor.
			expect((error as NeonProviderError).code).toBe("LEASE_EXPIRED");
		}
	});

	it("does not expire a claimed database", async () => {
		const nowMs = Date.parse("2026-12-30T00:00:00.000Z");
		const { driver } = buildDriver({ state: "reconciled", nowMs });
		const record = await driver.observe({
			identity: FIXTURE_IDENTITY,
			resourceRef: "hobo://yard/demo/data/main",
		});
		expect(() => {
			driver.assertLeaseLive(record);
		}).not.toThrow();
	});
});
