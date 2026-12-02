import {
	DURABLE_QUEUE_MAX_LIMITS,
	type DurableQueue,
	durableMessagingOperation,
} from "@hobo/core";
import {
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
	createDurableMessagingPortMetadataGrant,
} from "@hobo/runtime/durable-messaging-host";
import { createDurableQueueWitHost } from "@hobo/runtime/durable-queue-host";
import {
	createRivetDurableQueueActor,
	createRivetDurableTopicBusActor,
	createRivetDurableTopicMetadataGrant,
} from "@hobo/runtime-rivet";
import { expect, it } from "vitest";
import { bindle } from "../../../bindles/core/src/bindle.js";
import { sessionReplay } from "../../../bindles/core/src/session-replay.js";
import { createSqliteBusConformanceHost } from "../../../runtime/rivet/test/fixtures/durable-topic-bus-conformance.js";
import { createRivetBindleMessagingApplication } from "../src/rivet-bindle-messaging.js";

it("binds a queue and a provisioned topic to the same Rivet HTTP handler", async () => {
	const fixture = await createSqliteBusConformanceHost();
	try {
		const clientOptions = {
			...(await fixture.open("tenant-a")),
			metadataGrant: createRivetDurableTopicMetadataGrant(),
		};
		const bus = createRivetDurableTopicBusActor({
			actorName: clientOptions.binding.actorName,
			semanticDigest: clientOptions.binding.semanticDigest,
			now: () => 1000,
			resolveScope: () => ({ tenant: "tenant-a", instance: "orders" }),
			authorize: () => true,
			authorizeInstanceScope: () => true,
			verifyIngress: () => true,
		});
		const queue = createRivetDurableQueueActor({
			actorName: "jobs",
			queueKey: "jobs",
			semanticDigest: `sha256:${"d".repeat(64)}`,
			allow: ["enqueue"],
			limits: DURABLE_QUEUE_MAX_LIMITS,
			now: () => 1000,
			maxInFlight: 2,
			timeoutMs: 1000,
			authorize: () => true,
		});
		let sent = 0;
		const port: DurableQueue = {
			limits: async () => ({ status: "available", value: queue.limits }),
			enqueue: async (input) => {
				sent++;
				return {
					status: "committed",
					value: {
						messageId: "m1",
						idempotencyKey: input.message.idempotencyKey,
					},
				};
			},
			dequeue: async () => ({ status: "committed", value: [] }),
			complete: async () => ({ status: "rejected", code: "lease-lost" }),
			release: async () => ({ status: "rejected", code: "lease-lost" }),
			extendLease: async () => ({ status: "rejected", code: "lease-lost" }),
		};
		const transport = createDurableQueueWitHost(port, {
			limits: queue.limits,
			now: () => 1000,
			maxInFlight: 2,
			timeoutMs: 1000,
			authorize: () => true,
		});
		const definition = bindle("shop", (b) => {
			const events = b.topic().allow("publish");
			const jobs = b.queue().allow("enqueue");
			return {
				events,
				jobs,
				web: b
					.web()
					.with(sessionReplay({ enabled: false }))
					.dependsOn(events, jobs),
			};
		});
		let queueVerified = true;
		const options = {
			actorName: "web",
			bus,
			clientOptions,
			verifyScope: () => true,
			authorize: () => true,
			bindle: {
				bindleName: definition.name,
				applicationName: "web",
				resources: definition.resources,
				edges: definition.edges,
				bindings: [
					{ resourceName: "events", topic: "events", subscriptions: [] },
				],
			},
			operations: [
				{
					topic: "events",
					operation: durableMessagingOperation(10000, "topicnonce123456"),
				},
			],
			hostOptions: (
				topicPort: Parameters<
					Parameters<
						typeof createRivetBindleMessagingApplication
					>[0]["hostOptions"]
				>[0],
			) => {
				const portMetadataGrant = createDurableMessagingPortMetadataGrant({
					port: topicPort,
					limits: clientOptions.binding.limits,
					verify: () => true,
				});
				return {
					provisioning: {
						limitsGrant: createDurableMessagingLimitsGrant(),
						lifecycle: createDurableMessagingLifecycle(),
						portMetadataGrant,
						authorize: () => true,
					},
					application: {
						limitsGrant: createDurableMessagingLimitsGrant(),
						lifecycle: createDurableMessagingLifecycle(),
						portMetadataGrant,
						verify: () => true,
					},
				};
			},
			queues: [
				{
					resourceName: "jobs",
					queue,
					transport,
					maxInFlight: 2,
					timeoutMs: 1000,
				},
			],
			now: () => 1000,
			verifyQueue: () => queueVerified,
			application:
				(
					topics: Parameters<
						Parameters<
							typeof createRivetBindleMessagingApplication
						>[0]["application"]
					>[0],
					queues: Parameters<
						Parameters<
							typeof createRivetBindleMessagingApplication
						>[0]["application"]
					>[1],
				) =>
				async () => {
					const published = await topics.topic("events").publish({
						operation: {
							id: durableMessagingOperation(10000, "publishnonce1234").id,
							expiresAtMs: 10000n,
						},
						message: {
							id: "event-1",
							subject: "created",
							payload: new Uint8Array([7]),
							attributes: [],
						},
					});
					const enqueued = await queues.queue("jobs").enqueue({
						operation: {
							id: "v1.10000.queuenonce123456",
							expiresAtMs: 10000n,
						},
						message: {
							idempotencyKey: "job-1",
							body: new Uint8Array([1]),
							attributes: [],
						},
					});
					return Response.json({ topic: published.tag, queue: enqueued.tag });
				},
		};
		const app = createRivetBindleMessagingApplication(options);
		const handler = app.application.http.entrypoint();
		expect(
			await (await handler(new Request("https://example.test"))).json(),
		).toEqual({ topic: "committed", queue: "committed" });
		expect(sent).toBe(1);
		queueVerified = false;
		expect(
			(
				await app.queues.queue("jobs").enqueue({
					operation: { id: "v1.10000.queuenonce123457", expiresAtMs: 10000n },
					message: {
						idempotencyKey: "job-2",
						body: new Uint8Array([2]),
						attributes: [],
					},
				})
			).tag,
		).toBe("unknown");
		expect(sent).toBe(1);
		expect(() =>
			createRivetBindleMessagingApplication({ ...options, queues: [] }),
		).toThrow();
	} finally {
		await fixture.controls.close();
	}
});
