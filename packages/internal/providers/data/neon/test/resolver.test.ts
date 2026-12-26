import type {
	ResolveOutcome,
	ResourceLifecycleObservation,
	ResourceMutationJournal,
	ResourceRecordRepository,
} from "@hobo/core";
import { createClaimableOperationKeyDeriver } from "@hobo/core";
import { afterEach, describe, expect, it } from "vitest";
import {
	createInMemoryIdempotencyStore,
	createNeonClient,
} from "../src/client.js";
import { createNeonClaimableDatabaseDriver } from "../src/driver.js";
import { createNeonClaimableResolver } from "../src/resolver.js";
import {
	createStubCustody,
	createStubTransport,
	FIXTURE_IDENTITY,
	FIXTURE_NOW_MS,
	neonApi,
	recordedBody,
	verifyNeonApisHonouredPact,
} from "./harness.js";

afterEach(verifyNeonApisHonouredPact);

describe("Neon resolver actual driver composition", () => {
	it("creates one database, reads it, and adopts it after a restart", async () => {
		const transport = neonApi();
		const custody = createStubCustody();
		const clock = () => FIXTURE_NOW_MS;
		const driver = createNeonClaimableDatabaseDriver({
			client: createNeonClient({
				transport: transport.transport,
				store: createInMemoryIdempotencyStore(),
				clock,
			}),
			custody,
			clock,
		});
		const records = new Map<string, ResolveOutcome>();
		const repository: ResourceRecordRepository<ResolveOutcome> = {
			persistence: "durable-cas",
			async read(key) {
				return records.get(key);
			},
			async write(key, value) {
				records.set(key, value);
			},
			async readObservation() {
				return undefined;
			},
			async writeObservation(
				_key: string,
				_value: ResourceLifecycleObservation,
			) {
				throw new Error("unexpected retirement");
			},
		};
		const claims = new Map<string, string>();
		const journal: ResourceMutationJournal = {
			persistence: "durable-cas",
			async claim({ mutationId, requestDigest }) {
				const old = claims.get(mutationId);
				if (old && old !== requestDigest) throw new Error("intent changed");
				claims.set(mutationId, requestDigest);
				return { status: old ? "acknowledged" : "claimed" };
			},
			async acknowledge() {},
			async uncertain() {},
		};
		const configuration = {
			scope: {
				tenantId: "tenant",
				providerAccountId: "anonymous",
				scopeId: "deployment",
			},
			driver,
			custody,
			secretResolver: custody,
			deriveOperationKey: createClaimableOperationKeyDeriver(
				Uint8Array.from({ length: 32 }, (_, i) => i + 1),
			),
			repository,
			journal,
			clock,
		};
		const resolver = createNeonClaimableResolver(configuration);
		const request = {
			ref: {
				slot: "data" as const,
				productId: resolver.productId,
				logicalId: "database",
			},
			desired: { idempotencyKey: "author-key", ref: "hobo-test" },
			credentialRef: "vault://anonymous/provider",
		};
		const unexpected = async () => {
			throw new Error("driver owns its native HTTP client");
		};
		await expect(
			resolver.reconcile(
				{ ...request, desired: { ...request.desired, unsupported: true } },
				unexpected,
			),
		).rejects.toThrow("unsupported desired fields");
		expect(claims.size).toBe(0);
		expect(transport.creates).toHaveLength(0);
		if (!resolver.read) throw new Error("Neon resolver must implement read");
		expect(await resolver.read(request, unexpected)).toBeUndefined();
		expect(transport.requests).toHaveLength(0);

		const created = await resolver.reconcile(request, unexpected);
		expect(created.action).toBe("create");
		expect(created.outputs.ready).toBe(true);
		expect(transport.creates).toHaveLength(1);
		const read = await resolver.read(request, unexpected);
		expect(read?.physicalId).toBe(created.physicalId);
		expect(read?.outputs.ready).toBe(true);
		const restart = (api = transport.transport, nowMs = FIXTURE_NOW_MS) => {
			const clock = () => nowMs;
			return createNeonClaimableResolver({
				...configuration,
				clock,
				driver: createNeonClaimableDatabaseDriver({
					client: createNeonClient({
						transport: api,
						store: createInMemoryIdempotencyStore(),
						clock,
					}),
					custody,
					clock,
				}),
			});
		};
		const recovered = await restart().reconcile(request, unexpected);
		expect(recovered.physicalId).toBe(created.physicalId);
		expect(recovered.outputs.ready).toBe(true);
		expect(transport.creates).toHaveLength(1);
		expect(recovered.outputs.bindingRef).toBeDefined();
		const beforeTransfer = custody.deposits.length;
		for (const reader of [
			restart(neonApi({ state: "pending" }).transport),
			restart(neonApi({ state: "accepted" }).transport),
			restart(neonApi({ state: "reconciled" }).transport),
			restart(neonApi({ state: "identity-dead" }).transport),
			restart(transport.transport, FIXTURE_IDENTITY.expiresAtMs),
			restart(
				createStubTransport([
					{
						status: 403,
						body: JSON.stringify({ error: { code: "project_expired" } }),
					},
				]),
			),
		]) {
			const observed = await reader.read?.(request, unexpected);
			expect(observed?.physicalId).toBe(created.physicalId);
			expect(observed?.outputs).toMatchObject({
				ready: false,
				operationConfirmed: false,
				lifecycleStatus: "unknown",
				endpointFingerprint: created.outputs.endpointFingerprint,
			});
			expect(observed?.outputs).not.toHaveProperty("bindingRef");
		}
		expect(
			custody.deposits
				.slice(beforeTransfer)
				.every(({ scope }) => scope.purpose === "identity-assertion"),
		).toBe(true);
		const drifted = createStubTransport([
			{ status: 200, body: recordedBody("token") },
			{
				status: 200,
				body: recordedBody("credentials").replace("ep-fake-", "ep-moved-"),
			},
		]);
		await expect(
			restart(drifted).reconcile(request, unexpected),
		).rejects.toThrow("outcome is unconfirmed");
		const persisted = JSON.stringify([
			created,
			read,
			recovered,
			custody.deposits,
			...records.values(),
		]);
		expect(persisted).not.toContain("claimable.neon.tech/claim");
		expect(persisted).not.toContain(FIXTURE_IDENTITY.projectId);
		expect(persisted).not.toContain(FIXTURE_IDENTITY.identityAssertion);
		expect(persisted).not.toContain("REDACTED");
		expect(persisted).not.toContain("postgresql://");
		expect(created.physicalId).toMatch(/^claimable:[a-f0-9]{64}$/u);
		await expect(resolver.delete(request, unexpected)).rejects.toThrow(
			"no verified delete",
		);
	});
});
