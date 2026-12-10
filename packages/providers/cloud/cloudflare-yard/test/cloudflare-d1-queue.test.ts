import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { createAtomicDurableQueue } from "@hobo/runtime-core/atomic-durable-queue";
import { createDurableQueueWitHost } from "@hobo/runtime-core/durable-queue-host";
import * as Bundle from "alchemy/Bundle/Bundle";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import {
	createCloudflareD1QueueScope,
	createCloudflareD1QueueStore,
} from "../src/cloudflare-d1-queue.js";
import {
	cloudflareD1DurableQueueMapper,
	withCloudflareD1DurableQueue,
} from "../src/cloudflare-d1-queue-mapper.js";

function queueApp() {
	return bindle("shop", (b) => ({
		jobs: b.queue().allow("enqueue", "dequeue"),
	}));
}

async function mappedQueue() {
	const app = withCloudflareD1DurableQueue(queueApp(), { jobs: true });
	const mapping = mapBindleToAlchemy(
		app,
		{ queue: cloudflareD1DurableQueueMapper() },
		{
			assessRequirements: () => ({ status: "supported" as const }),
		},
	);
	return Effect.runPromise(
		Effect.provideService(mapping, StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
	);
}

it("maps an explicit durable queue to an Alchemy D1 database without read replicas", async () => {
	const result = await mappedQueue();
	expect(result.primary.jobs).toMatchObject({
		Type: "Cloudflare.D1Database",
		Props: { readReplication: { mode: "disabled" } },
	});
	expect(result.resources).toHaveLength(1);
	expect(() =>
		mapBindleToAlchemy(
			queueApp(),
			{ queue: cloudflareD1DurableQueueMapper() },
			{
				assessRequirements: () => ({ status: "supported" as const }),
			},
		),
	).toThrow("explicit bounded runtime choice");
});

it("uses D1 atomic revisions to isolate queues and reject competing writes", async () => {
	const simulator = new Miniflare({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "queues" },
	});
	try {
		const database = await simulator.getD1Database("DB");
		const first = createCloudflareD1QueueStore({ database, queueKey: "one" });
		const other = createCloudflareD1QueueStore({ database, queueKey: "two" });
		expect(await first.load()).toEqual({ status: "missing" });
		const outcomes = await Promise.all([
			first.compareAndSwap(0, new Uint8Array([0, 255, 7])),
			first.compareAndSwap(0, new Uint8Array([3])),
		]);
		expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
			"committed",
			"unknown",
		]);
		expect(await other.load()).toEqual({ status: "missing" });
		const saved = await first.load();
		expect(saved.status).toBe("available");
		if (saved.status !== "available") throw new Error("missing queue state");
		expect(saved.revision).toBe(1);
		expect([[0, 255, 7], [3]]).toContainEqual(Array.from(saved.bytes));
		expect(await first.compareAndSwap(1, new Uint8Array([9]))).toEqual({
			status: "committed",
		});
		expect(await first.load()).toEqual({
			status: "available",
			revision: 2,
			bytes: new Uint8Array([9]),
		});
	} finally {
		await simulator.dispose();
	}
});

it("does not treat a failed D1 response as an empty or committed result", async () => {
	const store = createCloudflareD1QueueStore({
		queueKey: "jobs",
		database: {
			prepare: () => ({
				bind: () => ({ all: async () => ({ success: false, results: [] }) }),
			}),
		},
	});
	expect(await store.load()).toEqual({ status: "unavailable" });
	expect(await store.compareAndSwap(0, new Uint8Array([1]))).toEqual({
		status: "unknown",
	});
});

it("scopes each declared queue independently in a multi-queue Bindle", async () => {
	const simulator = new Miniflare({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "queues" },
	});
	try {
		const database = await simulator.getD1Database("DB");
		const graph = {
			bindleName: "shop",
			applicationName: "web",
			resources: {
				web: {
					name: "web",
					kind: "application",
					declaredAllow: [],
					dependsOn: ["queue", "queue"],
				},
				orders: {
					name: "orders",
					kind: "queue",
					declaredAllow: ["enqueue"],
					dependsOn: [],
				},
				emails: {
					name: "emails",
					kind: "queue",
					declaredAllow: ["dequeue"],
					dependsOn: [],
				},
			},
			edges: [
				{ from: "web", to: "orders" },
				{ from: "web", to: "emails" },
			],
		};
		const make = (resourceName: string) =>
			createCloudflareD1QueueScope({
				graph,
				resourceName,
				database,
				queueKey: resourceName,
				limits: DURABLE_QUEUE_MAX_LIMITS,
				maxInFlight: 2,
				timeoutMs: 5000,
				now: () => 1000,
				verify: (claim) =>
					claim.database === database &&
					claim.queueKey === resourceName &&
					claim.grant.resourceName === resourceName,
			});
		expect(() =>
			createCloudflareD1QueueScope({
				graph,
				resourceName: "orders",
				database,
				queueKey: "orders",
				limits: DURABLE_QUEUE_MAX_LIMITS,
				maxInFlight: 2,
				timeoutMs: 5000,
				now: () => 1000,
				verify: new Proxy(() => true, {}),
			}),
		).toThrow("invalid_verifier");
		const orders = make("orders");
		const emails = make("emails");
		expect((await orders.queue.limits()).tag).toBe("available");
		expect((await emails.queue.limits()).tag).toBe("available");
		expect(
			(
				await orders.queue.enqueue({
					operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
					message: {
						idempotencyKey: "job",
						body: new Uint8Array([1]),
						attributes: [],
					},
				})
			).tag,
		).toBe("committed");
		expect(
			await emails.queue.dequeue({
				operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
				maxMessages: 1,
				visibilityTimeoutMs: 10n,
			}),
		).toMatchObject({ tag: "committed", val: [] });
		orders.revoke();
		expect((await orders.queue.limits()).tag).toBe("unavailable");
		expect((await emails.queue.limits()).tag).toBe("available");
		emails.revoke();
		expect(() => make("unknown")).toThrow("invalid_binding");
	} finally {
		await simulator.dispose();
	}
});

it("routes each queue to its mapped D1 database and rejects a swapped binding", async () => {
	const app = bindle("shop", (b) => ({
		orders: b.queue().allow("enqueue", "dequeue"),
		emails: b.queue().allow("enqueue", "dequeue"),
	}));
	const mapping = mapBindleToAlchemy(
		withCloudflareD1DurableQueue(app, { orders: true, emails: true }),
		{ queue: cloudflareD1DurableQueueMapper() },
		{ assessRequirements: () => ({ status: "supported" as const }) },
	);
	const mapped = await Effect.runPromise(
		Effect.provideService(mapping, StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
	);
	const ordersResource = mapped.primary.orders;
	const emailsResource = mapped.primary.emails;
	expect(ordersResource).toMatchObject({
		Type: "Cloudflare.D1Database",
		Props: { readReplication: { mode: "disabled" } },
	});
	expect(emailsResource).toMatchObject({
		Type: "Cloudflare.D1Database",
		Props: { readReplication: { mode: "disabled" } },
	});
	if (!ordersResource?.FQN || !emailsResource?.FQN)
		throw new Error("mapped databases missing");
	expect(ordersResource.FQN).not.toBe(emailsResource.FQN);
	const simulator = new Miniflare({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { ORDERS: ordersResource.FQN, EMAILS: emailsResource.FQN },
	});
	try {
		const ordersDb = await simulator.getD1Database("ORDERS");
		const emailsDb = await simulator.getD1Database("EMAILS");
		const graph = {
			bindleName: "shop",
			applicationName: "web",
			resources: {
				web: {
					name: "web",
					kind: "application",
					declaredAllow: [],
					dependsOn: ["queue", "queue"],
				},
				orders: {
					name: "orders",
					kind: "queue",
					declaredAllow: ["enqueue", "dequeue"],
					dependsOn: [],
				},
				emails: {
					name: "emails",
					kind: "queue",
					declaredAllow: ["enqueue", "dequeue"],
					dependsOn: [],
				},
			},
			edges: [
				{ from: "web", to: "orders" },
				{ from: "web", to: "emails" },
			],
		};
		const make = (
			resourceName: "orders" | "emails",
			database: typeof ordersDb,
		) =>
			createCloudflareD1QueueScope({
				graph,
				resourceName,
				database,
				queueKey: "shared-key",
				limits: DURABLE_QUEUE_MAX_LIMITS,
				maxInFlight: 2,
				timeoutMs: 5000,
				now: () => 1000,
				verify: (claim) =>
					claim.database ===
						(resourceName === "orders" ? ordersDb : emailsDb) &&
					claim.queueKey === "shared-key" &&
					claim.grant.resourceName === resourceName,
			});
		const orders = make("orders", ordersDb);
		const emails = make("emails", emailsDb);
		const swapped = make("orders", emailsDb);
		const message = {
			idempotencyKey: "order",
			body: new Uint8Array([1, 2]),
			attributes: [],
		};
		expect(
			(
				await swapped.queue.enqueue({
					operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
					message,
				})
			).tag,
		).toBe("unknown");
		expect(
			(
				await orders.queue.enqueue({
					operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
					message,
				})
			).tag,
		).toBe("committed");
		expect(
			await emails.queue.dequeue({
				operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
				maxMessages: 1,
				visibilityTimeoutMs: 10n,
			}),
		).toMatchObject({ tag: "committed", val: [] });
		expect(
			await orders.queue.dequeue({
				operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
				maxMessages: 1,
				visibilityTimeoutMs: 10n,
			}),
		).toMatchObject({
			tag: "committed",
			val: [{ body: new Uint8Array([1, 2]) }],
		});
		orders.revoke();
		emails.revoke();
		swapped.revoke();
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("runs the durable queue in workerd against its D1 binding across requests", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-d1-queue-worker-"));
	let simulator: Miniflare | undefined;
	try {
		const mapped = await mappedQueue();
		const databaseId = mapped.primary.jobs?.FQN;
		if (!databaseId) throw new Error("mapped D1 database missing");
		await Effect.runPromise(
			Bundle.build(
				{
					input: fileURLToPath(
						new URL("./fixtures/cloudflare-d1-queue-app.ts", import.meta.url),
					),
					platform: "node",
					resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
					plugins: [],
				},
				{
					dir: directory,
					format: "esm",
					entryFileNames: "main.js",
					codeSplitting: false,
				},
			),
		);
		simulator = new Miniflare({
			compatibilityDate: "2026-01-01",
			workers: [
				{
					name: "app",
					compatibilityFlags: ["nodejs_compat"],
					modules: true,
					script: await readFile(join(directory, "main.js"), "utf8"),
					d1Databases: { DB: databaseId },
				},
			],
		});
		expect(
			await (await simulator.dispatchFetch("http://test/denied")).json(),
		).toEqual({ tag: "unknown" });
		expect(
			await (await simulator.dispatchFetch("http://test/revoked")).json(),
		).toEqual({ tag: "unknown" });
		const database = await simulator.getD1Database("DB");
		expect(
			await createCloudflareD1QueueStore({ database, queueKey: "jobs" }).load(),
		).toEqual({ status: "missing" });
		expect(
			await (await simulator.dispatchFetch("http://test/enqueue")).json(),
		).toEqual({ tag: "committed" });
		expect(
			await (
				await simulator.dispatchFetch("http://test/forbidden-dequeue")
			).json(),
		).toEqual({ tag: "unknown", body: [] });
		expect(
			await (await simulator.dispatchFetch("http://test/enqueue")).json(),
		).toEqual({ tag: "committed" });
		expect(
			await (await simulator.dispatchFetch("http://test/dequeue")).json(),
		).toEqual({ tag: "committed", body: [4, 7] });
	} finally {
		await simulator?.dispose();
		await rm(directory, { recursive: true, force: true });
	}
});

it("reconciles a lost D1 write response through the asynchronous queue host", async () => {
	const simulator = new Miniflare({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "queues" },
	});
	try {
		const database = await simulator.getD1Database("DB");
		let loseResponse = true;
		const store = createCloudflareD1QueueStore({
			queueKey: "jobs",
			database: {
				prepare(query) {
					return {
						bind(...values) {
							return {
								async all() {
									const result = await database
										.prepare(query)
										.bind(...values)
										.all();
									if (loseResponse && query.startsWith("INSERT")) {
										loseResponse = false;
										throw new Error("response lost");
									}
									return result;
								},
							};
						},
					};
				},
			},
		});
		const limits = {
			...DURABLE_QUEUE_MAX_LIMITS,
			nameBytes: 32,
			payloadBytes: 64,
			attributeCount: 2,
			attributeBytes: 32,
			batchSize: 2,
			leaseMs: 100,
			operationWindowMs: 10_000,
			retainedMessages: 4,
			retainedReceipts: 20,
			deliveryAttempts: 2,
		};
		const queue = createAtomicDurableQueue({ store, limits, now: () => 1000 });
		const host = createDurableQueueWitHost(queue, {
			limits,
			maxInFlight: 2,
			timeoutMs: 5000,
			now: () => 1000,
			authorize: () => true,
		});
		const message = {
			operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
			message: {
				idempotencyKey: "job",
				body: new Uint8Array([0, 255, 7]),
				attributes: [{ key: "kind", value: "example" }],
			},
		};
		expect((await host.enqueue(message)).tag).toBe("unknown");
		expect((await host.enqueue(message)).tag).toBe("committed");
		const delivery = await host.dequeue({
			operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
			maxMessages: 1,
			visibilityTimeoutMs: 10n,
		});
		expect(delivery.tag).toBe("committed");
		if (delivery.tag !== "committed") throw new Error("delivery failed");
		expect(delivery.val).toHaveLength(1);
		expect(delivery.val[0]?.body).toEqual(new Uint8Array([0, 255, 7]));
		expect(delivery.val[0]?.attributes).toEqual([
			{ key: "kind", value: "example" },
		]);
	} finally {
		await simulator.dispose();
	}
});
