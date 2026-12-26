import type {
	ResolveOutcome,
	ResourceMutationJournal,
	ResourceRecordRepository,
} from "@hobo/core";
import { createClaimableOperationKeyDeriver } from "@hobo/core";
import {
	createCapabilityProfileRegistry,
	DEFAULT_TRUST_POLICY,
	parseCapabilityRequirement,
	STANDARD_CAPABILITY_PROFILES,
	selectCapabilityImplementation,
} from "@hobo/manifest-profiles";
import { describe, expect, it } from "vitest";
import { parseClaimableNeonIdentity } from "../src/claimable-client.js";
import { createClaimableNeonCandidate } from "../src/claimable-definition.js";
import { createClaimableNeonDriver } from "../src/claimable-driver.js";
import { createClaimableNeonResolver } from "../src/claimable-resolver.js";
import {
	ASSERTION,
	clientFor,
	EXPIRES_AT,
	fakeClaimableNeon,
	IDENTITY,
	intentStore,
	NOW,
	type OwnerPhase,
	PROJECT_ID,
	REGISTRATION,
} from "./claimable-neon.js";
import { createStubCustody } from "./harness.js";

const RESOURCE = "hobo-resource://tenant/database";
const TARGET = { identity: IDENTITY, resourceRef: RESOURCE };
const PRIVATE =
	/synthetic-identity|synthetic-access|neondb_owner|quiet-fog|user_code/u;

function world() {
	const neon = fakeClaimableNeon();
	const custody = createStubCustody();
	const store = intentStore();
	const driver = () =>
		createClaimableNeonDriver({
			client: clientFor(neon.http, { store }),
			custody,
			clock: () => NOW,
			producerEvidenceRef: "hobo.evidence/test",
		});
	return { neon, custody, driver };
}

describe("the Claimable Neon driver", () => {
	it("creates a database and returns only references to its secrets", async () => {
		const { neon, custody, driver } = world();
		const created = await driver().provision({
			...REGISTRATION,
			resourceRef: RESOURCE,
		});
		expect(created.observation).toMatchObject({
			state: "unclaimed",
			access: {
				databaseName: "neondb",
				expiresAtMs: Date.parse(EXPIRES_AT),
				endpoints: {
					pooled: {
						host: "ep-quiet-fog-123456-pooler.c-2.us-east-2.aws.neon.tech",
					},
					direct: {
						host: "ep-quiet-fog-123456.c-2.us-east-2.aws.neon.tech",
					},
				},
			},
		});
		expect(parseClaimableNeonIdentity(created.identity.expose())).toEqual(
			IDENTITY,
		);
		expect(JSON.stringify(created)).not.toMatch(
			/synthetic-identity|neondb_owner|user_code/u,
		);
		expect(custody.deposits.map(({ scope }) => scope.purpose)).toEqual([
			"native-resource-id",
			"connection-string-pooled",
			"connection-string-direct",
		]);
		expect(neon.sent("POST", `/v1/projects/${PROJECT_ID}/claim`)).toBe(0);
	});

	it("hands the project over and follows the transfer to its end", async () => {
		const { neon, custody, driver } = world();
		const running = driver();
		await running.provision({ ...REGISTRATION, resourceRef: RESOURCE });
		const offer = await running.handOver(TARGET);
		expect(offer).toMatchObject({
			expiresAtMs: NOW + 900_000,
			pollIntervalMs: 5_000,
		});
		expect(JSON.stringify(offer)).not.toContain("user_code");
		expect(custody.deposits.at(-1)?.scope.purpose).toBe("claim-url");
		expect(await running.claimState(IDENTITY)).toBe("awaiting-owner");

		neon.continueToNeon();
		expect((await running.observe(TARGET)).state).toBe("awaiting-owner");
		neon.phase = "accepted";
		expect((await running.observe(TARGET)).state).toBe("claiming");
		neon.phase = "reconciled";
		expect((await running.observe(TARGET)).state).toBe("claimed");
	});

	it.each([
		["reconciled", "claimed"],
		["expired", "expired"],
	] as const)(
		"observes a project that is %s after a restart as %s",
		async (phase: OwnerPhase, state) => {
			const { neon, driver } = world();
			neon.phase = phase;
			expect(await driver().observe(TARGET)).toEqual({
				state,
				observedAtMs: NOW,
			});
		},
	);

	it("does not say why a project ended when Neon does not", async () => {
		const { driver } = world();
		expect(
			await driver().observe({
				...TARGET,
				identity: { ...IDENTITY, assertion: `${ASSERTION}-revoked` },
			}),
		).toEqual({ state: "closed", observedAtMs: NOW });
	});

	it.each([
		"postgresql://o:p@ep-a-pooler.example.com/neondb?sslmode=require",
		"postgresql://o:p@ep-a-pooler.us-east-2.aws.neon.tech/neondb?sslmode=disable",
		"postgresql://o:p@ep-a.us-east-2.aws.neon.tech/neondb?sslmode=require",
	])("refuses to store an unexpected connection string", async (url) => {
		const { neon, custody, driver } = world();
		neon.databaseUrl = url;
		await expect(driver().observe(TARGET)).rejects.toMatchObject({
			code: "PROVIDER_CONTRACT_CHANGED",
		});
		expect(custody.deposits).toEqual([]);
	});
});

it("recovers the registered project after a failed read, reads after a restart, and refuses the delete Neon does not document", async () => {
	const { neon, custody, driver } = world();
	const records = new Map<string, ResolveOutcome>();
	const repository: ResourceRecordRepository<ResolveOutcome> = {
		persistence: "durable-cas",
		read: async (key) => records.get(key),
		write: async (key, value) => {
			records.set(key, value);
		},
		readObservation: async () => undefined,
		writeObservation: async () => {},
	};
	const claims = new Map<string, string>();
	const journal: ResourceMutationJournal = {
		persistence: "durable-cas",
		async claim({ mutationId, requestDigest }) {
			const held = claims.has(mutationId);
			claims.set(mutationId, requestDigest);
			return { status: held ? "acknowledged" : "claimed" };
		},
		async acknowledge() {},
		async uncertain() {},
	};
	const resolver = () =>
		createClaimableNeonResolver({
			scope: {
				tenantId: "tenant",
				providerAccountId: "anonymous",
				scopeId: "deployment",
			},
			driver: driver(),
			custody,
			secretResolver: custody,
			deriveOperationKey: createClaimableOperationKeyDeriver(
				Uint8Array.from({ length: 32 }, (_, index) => index + 1),
			),
			repository,
			journal,
			clock: () => NOW,
		});
	const request = {
		ref: {
			slot: "data" as const,
			productId: resolver().productId,
			logicalId: "database",
		},
		desired: { idempotencyKey: "author-key", source: "hobo-test" },
		credentialRef: "vault://anonymous/provider",
	};
	const unexpected = async () => {
		throw new Error("the driver owns its HTTP client");
	};
	await expect(
		resolver().reconcile(
			{ ...request, desired: { ...request.desired, region: "aws-us-west-2" } },
			unexpected,
		),
	).rejects.toThrow("unsupported desired fields");
	expect(neon.requests).toEqual([]);

	neon.fault = ({ url }) => (url.endsWith("/credentials") ? "lost" : undefined);
	await expect(resolver().reconcile(request, unexpected)).rejects.toThrow(
		"outcome is unconfirmed",
	);
	expect(records.size).toBe(0);
	neon.fault = undefined;
	const created = await resolver().reconcile(request, unexpected);
	const again = await resolver().reconcile(request, unexpected);
	expect(created.outputs).toMatchObject({
		ready: true,
		claimState: "unclaimed",
		expirySource: "provider-reported",
	});
	expect(again.physicalId).toBe(created.physicalId);
	expect(neon.registrations).toBe(1);

	neon.phase = "reconciled";
	const claimed = await resolver().read?.(request, unexpected);
	expect(claimed?.outputs).toMatchObject({
		ready: false,
		claimState: "claimed",
	});
	expect(JSON.stringify([created, again, claimed, [...records]])).not.toMatch(
		PRIVATE,
	);
	await expect(resolver().delete(request, unexpected)).rejects.toThrow(
		"no verified delete",
	);
});

describe("selecting Claimable Neon", () => {
	const select = (evidenceCheckedAt?: string) =>
		selectCapabilityImplementation({
			requirement: parseCapabilityRequirement({
				requiredProfiles: [{ profileId: "data.postgres/v1" }],
			}),
			registry: createCapabilityProfileRegistry(STANDARD_CAPABILITY_PROFILES),
			candidates: [
				createClaimableNeonCandidate({
					hasRegisteredDriver: true,
					...(evidenceCheckedAt === undefined
						? undefined
						: { evidenceCheckedAt }),
				}),
			],
			policy: DEFAULT_TRUST_POLICY,
			nowMs: NOW,
		});

	it("offers the product only while a person's evidence date is valid", () => {
		expect(select("2026-12-20").winner?.definitionId).toBe(
			"neon.claimable-postgres/v1",
		);
		expect(select("2026-08-08").rejections).toMatchObject([
			{ code: "EVIDENCE_STALE" },
		]);
		expect(select().rejections).toMatchObject([{ code: "EVIDENCE_STALE" }]);
	});
});
