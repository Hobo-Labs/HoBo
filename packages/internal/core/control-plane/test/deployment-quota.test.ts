import { parseManifest } from "@hobo/bindles";
import {
	createEventEnvelope,
	type EventEnvelope,
	type EventStore,
	OptimisticSequenceConflictError,
	type PrincipalRef,
} from "@hobo/core";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { describe, expect, it } from "vitest";
import {
	createInProcessCredentialBroker,
	createInProcessExecutor,
	type DeploymentPlan,
	type DeploymentQuotaAuthority,
	deploy,
	releaseDeploymentQuota,
	runCompensation,
	runOrchestrator,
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
			released.add(claimKey);
			return { kind: held.delete(claimKey) ? "released" : "existing" };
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

function bindle(port: string, names: readonly string[] = ["sessions"]) {
	return parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources: Object.fromEntries(
			names.map((name) => [name, { type: "data.v1", port }]),
		),
	});
}

function harness(limit: number) {
	const { store, log } = memoryStore();
	const { quota, held } = memoryQuota(limit);
	const actorHost = createInMemoryActorHost();
	const broken = new Set<string>();
	const existing = new Set<string>();
	const orchestrator = {
		store,
		actorHost,
		tenantQuota: quota,
		broker: createInProcessCredentialBroker(),
		executor: createInProcessExecutor({
			iac: {
				id: "local",
				preview: async () => ({ summary: "one change", changes: 1 }),
				apply: async ({ deploymentId, resourceId }) => {
					if (broken.has(resourceId))
						throw Object.assign(new Error("apply refused"), {
							requiresReconciliation: false,
							executionOutcome: "not-started",
						});
					existing.add(`${deploymentId}/${resourceId}`);
					return {};
				},
				destroy: async ({ deploymentId, resourceId }) => {
					existing.delete(`${deploymentId}/${resourceId}`);
				},
				refresh: async () => ({ drift: false, observed: {} }),
			},
		}),
	};
	const scope = { tenant: "acme", actor: ALICE };
	const h = {
		log,
		held,
		quota,
		broken,
		existing,
		up: (
			deploymentId: string,
			port = "kv",
			names?: readonly string[],
			tenantQuota = quota,
		) =>
			deploy(
				{ store, actorHost, registry, tenantQuota },
				{ deploymentId, bindle: bindle(port, names) },
				scope,
			),
		plan: async (
			deploymentId: string,
			names?: readonly string[],
			tenantQuota = quota,
		) => {
			const planned = await h.up(deploymentId, "kv", names, tenantQuota);
			if (planned.status !== "planned") throw new Error(planned.reason);
			return planned.plan;
		},
		run: (deploymentId: string, plan: DeploymentPlan) =>
			runOrchestrator(orchestrator, plan, deploymentId, scope),
		down: (deploymentId: string, plan: DeploymentPlan) =>
			runCompensation(
				orchestrator,
				plan,
				deploymentId,
				{ resourceId: "sessions", reason: "operator-requested teardown" },
				scope,
			),
		release: (deploymentId: string) =>
			releaseDeploymentQuota(
				{ store, tenantQuota: quota },
				{ tenant: "acme", deploymentId },
			),
	};
	return h;
}

function pausedClaim(quota: DeploymentQuotaAuthority) {
	const claimed = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const paused: DeploymentQuotaAuthority = {
		claim: async (request) => {
			const claim = await quota.claim(request);
			claimed.resolve();
			await resume.promise;
			return claim;
		},
		release: (reference) => quota.release(reference),
	};
	return { paused, claimed: claimed.promise, resume: () => resume.resolve() };
}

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
		const plan = await h.plan("web");
		await h.up("web");
		expect((await h.run("web", plan)).status).toBe("deployed");
		await h.release("web");
		expect(h.held.size).toBe(1);

		expect((await h.down("web", plan)).status).toBe("rolled-back");
		await h.release("web");
		await h.release("web");
		expect(h.held.size).toBe(0);
		expect((await h.up("api")).status).toBe("planned");
	});

	it("returns the unit of a deployment that never provisioned anything", async () => {
		const h = harness(1);
		await h.down("web", await h.plan("web"));
		await h.release("web");
		expect(h.held.size).toBe(0);
	});

	it("returns the unit when a failed first apply is rolled back", async () => {
		const h = harness(1);
		h.broken.add("b");
		const plan = await h.plan("web", ["a", "b"]);
		await h.run("web", plan);
		expect((await h.down("web", plan)).status).toBe("rolled-back");
		expect(h.existing.size).toBe(0);
		await h.release("web");
		expect(h.held.size).toBe(0);
	});

	it("claims for a redeployment only when the orchestrator reopens it", async () => {
		const h = harness(1);
		const plan = await h.plan("web");
		await h.run("web", plan);
		await h.down("web", plan);
		expect((await h.up("web")).status).toBe("planned");
		expect(h.held.size).toBe(0);
		expect((await h.run("web", plan)).status).toBe("deployed");
		expect(h.held.size).toBe(1);
	});

	it.each([
		{ change: "the same resources", names: ["sessions"] },
		{ change: "different resources", names: ["sessions", "carts"] },
	])(
		"holds nothing for a redeployment of $change that never ran",
		async ({ names }) => {
			const h = harness(1);
			const plan = await h.plan("web");
			await h.run("web", plan);
			await h.down("web", plan);
			await h.down("web", await h.plan("web", names));
			await h.release("web");
			expect(h.held.size).toBe(0);
			expect((await h.up("api")).status).toBe("planned");
		},
	);

	it("gives the unit back when the first plan is rejected", async () => {
		const h = harness(1);
		expect((await h.up("web", "queue")).status).toBe("rejected");
		expect((await h.up("web", "queue")).status).toBe("rejected");
		expect(h.held.size).toBe(0);
		expect((await h.up("web")).status).toBe("planned");
		expect((await h.up("web", "queue")).status).toBe("rejected");
		expect(h.held.size).toBe(1);
	});

	it("repeats a release that failed after a rejection", async () => {
		const h = harness(1);
		const failing: DeploymentQuotaAuthority = {
			claim: (request) => h.quota.claim(request),
			release: async () => {
				throw new Error("the quota store is down");
			},
		};
		await expect(h.up("web", "queue", undefined, failing)).rejects.toThrow(
			"the quota store is down",
		);
		expect(h.held.size).toBe(1);
		expect((await h.up("web", "queue")).status).toBe("rejected");
		expect(h.held.size).toBe(0);
	});

	it("releases a long history once, not again on every deploy", async () => {
		const h = harness(1);
		for (const _ of [1, 2, 3, 4]) {
			await h.up("web", "queue");
			await h.up("web", "stream");
		}
		let released = 0;
		await h.up("web", "queue", undefined, {
			claim: (request) => h.quota.claim(request),
			release: (reference) => {
				released += 1;
				return h.quota.release(reference);
			},
		});
		expect(released).toBeLessThanOrEqual(3);
	});
});

describe("deployment quota under concurrency", () => {
	it("claims again when a rejection released the unit it had claimed", async () => {
		const h = harness(1);
		const { paused, claimed, resume } = pausedClaim(h.quota);
		const slow = h.up("web", "kv", undefined, paused);
		await claimed;
		expect((await h.up("web", "queue")).status).toBe("rejected");
		resume();
		expect((await slow).status).toBe("planned");
		expect(h.held.size).toBe(1);
		await expect(h.up("api")).rejects.toMatchObject({
			reason: "limit-reached",
		});
	});

	it("claims again when a teardown finished under an update", async () => {
		const h = harness(1);
		const plan = await h.plan("web");
		await h.run("web", plan);
		const { paused, claimed, resume } = pausedClaim(h.quota);
		const update = h.up("web", "kv", ["sessions", "carts"], paused);
		await claimed;
		await h.down("web", plan);
		await h.release("web");
		resume();
		expect((await update).status).toBe("planned");
		expect(h.held.size).toBe(0);
	});

	it("accepts an update while the orchestrator keeps recording progress", async () => {
		const h = harness(1);
		const plan = await h.plan("web");
		const busy: DeploymentQuotaAuthority = {
			claim: async (request) => {
				const claim = await h.quota.claim(request);
				await h.run("web", plan);
				return claim;
			},
			release: (reference) => h.quota.release(reference),
		};
		const before = h.log.length;
		const update = await h.up("web", "kv", ["sessions", "carts"], busy);
		expect(update.status).toBe("planned");
		expect(
			h.log.slice(before).filter((e) => e.type === "deployment.Requested"),
		).toHaveLength(1);
		expect(h.held.size).toBe(1);
	});

	it.each([
		{ slow: "a new deployment", existing: false },
		{ slow: "a replayed plan", existing: true },
	])(
		"returns the unit $slow claimed from an old history",
		async ({ existing }) => {
			const h = harness(2);
			const unlimited: DeploymentQuotaAuthority = {
				claim: async () => ({}),
				release: async () => ({ kind: "existing" }),
			};
			const plan = existing
				? await h.plan("web", undefined, unlimited)
				: undefined;
			const reached = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const late: DeploymentQuotaAuthority = {
				claim: async (request) => {
					reached.resolve();
					await resume.promise;
					return h.quota.claim(request);
				},
				release: (reference) => h.quota.release(reference),
			};
			const slow = h.up("web", "kv", undefined, late);
			await reached.promise;
			if (plan) await h.down("web", plan);
			else await h.up("web", "queue");
			await h.release("web");
			resume.resolve();
			await slow;
			expect(h.held.size).toBe(plan ? 0 : 1);
		},
	);

	it("claims a unit before the orchestrator reopens a deployment", async () => {
		const h = harness(1);
		const plan = await h.plan("web");
		await h.run("web", plan);
		await h.down("web", plan);
		await h.release("web");
		await h.up("api");
		const before = h.log.length;
		await expect(h.run("web", plan)).rejects.toMatchObject({
			code: "gateway.quota-denied",
		});
		expect(h.log).toHaveLength(before);
		expect(h.existing.size).toBe(0);
	});
});
