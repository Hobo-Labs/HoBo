import { parseManifest } from "@hobo/bindles";
import {
	createEventEnvelope,
	type EventEnvelope,
	type EventInput,
	type EventStore,
	OptimisticSequenceConflictError,
	type PrincipalRef,
} from "@hobo/core";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { describe, expect, it } from "vitest";
import {
	type DeploymentQuotaAuthority,
	deploy,
	deploymentStreamId,
	releaseDeploymentQuota,
	resourceDestroyed,
	resourceProvisioning,
} from "../src/index.js";
import type { PlannerRegistry } from "../src/registry/catalog.js";

const ALICE: PrincipalRef = { kind: "user", id: "user:alice" };

function memoryStore() {
	const log: EventEnvelope[] = [];
	const store: EventStore = {
		async append(streamId, events, { expectedSeq, tenant, actor }) {
			const held = log.filter((event) => event.streamId === streamId);
			if (held.length !== expectedSeq)
				throw new OptimisticSequenceConflictError(
					streamId,
					expectedSeq,
					held.length,
				);
			const appended = events.map((event, index) =>
				createEventEnvelope({
					...event,
					tenant,
					actor,
					id: `event-${log.length + index + 1}`,
					streamId,
					seq: held.length + index + 1,
					ts: "2026-12-01T00:00:00.000Z",
				}),
			);
			log.push(...appended);
			return { streamId, appended, deduped: [] };
		},
		async *read(streamId, fromSeq = 1) {
			yield* log.filter(
				(event) => event.streamId === streamId && event.seq >= fromSeq,
			);
		},
		subscribe: () => ({ unsubscribe() {} }),
		snapshot: async () => {
			throw new Error("no snapshots");
		},
	};
	return { store, log };
}

function denied(code: string): Error {
	return Object.assign(new Error(code), { code });
}

function memoryQuota(limit: number) {
	const held = new Set<string>();
	const released = new Set<string>();
	const quota: DeploymentQuotaAuthority = {
		async claim({ claimKey }) {
			if (released.has(claimKey)) throw denied("claim-released");
			if (!held.has(claimKey) && held.size >= limit)
				throw denied("limit-reached");
			held.add(claimKey);
			return {};
		},
		async release({ claimKey }) {
			if (!held.has(claimKey) && !released.has(claimKey))
				throw denied("claim-unknown");
			held.delete(claimKey);
			released.add(claimKey);
			return {};
		},
	};
	return { quota, held };
}

const registry: PlannerRegistry = {
	catalogHash: "sha256:test",
	providers: () => ["self"],
	definitions: () => [
		{
			port: "kv",
			id: "kv",
			providerId: "self",
			features: [],
			regions: ["eu"],
			specificity: 1,
			priority: 1,
			cost: {
				sku: "local",
				marginalPrice: "0",
				unit: "hour",
				pricingStatus: "verified-zero",
			},
			satisfies: (request) =>
				request.port === "kv" ? { kind: "full" } : { kind: "none" },
		},
	],
};

function bindle(port: string) {
	return parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources: { sessions: { type: "data.v1", port } },
	});
}

function harness(limit: number) {
	const { store, log } = memoryStore();
	const { quota, held } = memoryQuota(limit);
	const actorHost = createInMemoryActorHost();
	return {
		log,
		held,
		up: (deploymentId: string, port = "kv") =>
			deploy(
				{ store, actorHost, registry, tenantQuota: quota },
				{ deploymentId, bindle: bindle(port) },
				{ tenant: "acme", actor: ALICE },
			),
		release: (deploymentId: string) =>
			releaseDeploymentQuota(
				{ store, tenantQuota: quota },
				{ tenant: "acme", deploymentId },
			),
		record: (deploymentId: string, event: EventInput) => {
			const streamId = deploymentStreamId(deploymentId);
			return store.append(streamId, [event], {
				expectedSeq: log.filter((held) => held.streamId === streamId).length,
				tenant: "acme",
				actor: ALICE,
			});
		},
	};
}

const provisioning = (deploymentId: string) =>
	resourceProvisioning({ deploymentId, resourceId: "sessions" });
const destroyed = (deploymentId: string) =>
	resourceDestroyed({
		deploymentId,
		resourceId: "sessions",
		finalStateHash: "sha256:gone",
	});

describe("deployment quota at the gateway", () => {
	it("refuses a deployment over the limit without recording anything", async () => {
		const h = harness(1);
		expect((await h.up("web")).status).toBe("planned");
		const before = h.log.length;
		await expect(h.up("api")).rejects.toMatchObject({
			code: "gateway.quota-denied",
			reason: "limit-reached",
		});
		expect(h.log).toHaveLength(before);
	});

	it("holds one unit through a retry and returns it only after teardown", async () => {
		const h = harness(1);
		await h.up("web");
		await h.up("web");
		await h.record("web", provisioning("web"));
		await h.release("web");
		expect(h.held.size).toBe(1);

		await h.record("web", destroyed("web"));
		await h.release("web");
		await h.release("web");
		expect(h.held.size).toBe(0);
		expect((await h.up("api")).status).toBe("planned");
	});

	it("counts a redeployed deployment once when nobody released it", async () => {
		const h = harness(1);
		await h.up("web");
		await h.record("web", provisioning("web"));
		await h.record("web", destroyed("web"));
		expect((await h.up("web")).status).toBe("planned");
		expect(h.held.size).toBe(1);
	});

	it("gives the unit back when the first plan is rejected", async () => {
		const h = harness(1);
		expect((await h.up("web", "queue")).status).toBe("rejected");
		expect((await h.up("web", "queue")).status).toBe("rejected");
		expect(h.held.size).toBe(0);
		expect((await h.up("web")).status).toBe("planned");
		expect((await h.up("web", "queue")).status).toBe("rejected");
		expect(h.held.size).toBe(1);
	});
});
