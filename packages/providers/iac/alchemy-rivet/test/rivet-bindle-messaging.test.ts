import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import {
	DURABLE_QUEUE_MAX_LIMITS,
	type DurableQueue,
	durableMessagingOperation,
	parseIsoInstant,
	parseScheduleId,
} from "@hobo/core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
	createDurableMessagingPortMetadataGrant,
} from "@hobo/runtime-core/durable-messaging-host";
import { createDurableQueueWitHost } from "@hobo/runtime-core/durable-queue-host";
import {
	createRivetDurableQueueActor,
	createRivetDurableTopicBusActor,
	createRivetDurableTopicMetadataGrant,
	createRivetJobActor,
	createRivetSchedulerActor,
} from "@hobo/runtime-rivet";
import * as Provider from "alchemy/Provider";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { createSqliteBusConformanceHost } from "../../../runtime/rivet/test/fixtures/durable-topic-bus-conformance.js";
import { createRivetBindleMessagingApplication } from "../src/rivet-bindle-messaging.js";
import { createRivetBindleMessagingMappers } from "../src/rivet-bindle-messaging-mapper.js";
import {
	bindRivetBindleTopicEntrypoint,
	isRivetHttpTopicBusApplication,
} from "../src/rivet-http-topic-bus.js";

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
		const worker = createRivetJobActor({
			actorName: "worker",
			semanticDigest: `sha256:${"f".repeat(64)}`,
			maxAttempts: 4,
			maxInFlight: 2,
			authorize: () => true,
			verifyRun: () => true,
			run: () => {},
		});
		const clock = createRivetSchedulerActor({
			actorName: "clock",
			semanticDigest: `sha256:${"e".repeat(64)}`,
			maxSchedules: 4,
			maxInFlight: 2,
			authorize: () => true,
			verifyFire: () => true,
			onFire: () => {},
		});
		const scheduleTransport = {
			cron: async () => ({
				tag: "denied" as const,
				val: "unsupported" as const,
			}),
			async every(input: { scheduleId: string; everyMs: number }) {
				return {
					tag: "ok" as const,
					val: {
						scheduleId: parseScheduleId(input.scheduleId),
						everyMs: input.everyMs,
						nextFireAt: parseIsoInstant("2026-06-26T00:00:05.000Z"),
						deduped: false,
					},
				};
			},
		};
		let submitted = 0;
		const jobTransport = {
			async submit(input: { attemptId: string; payload: Uint8Array }) {
				submitted++;
				return {
					status: "accepted" as const,
					attemptId: input.attemptId,
					receipt: "worker-receipt",
				};
			},
		};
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
			const clock = b.schedule();
			const worker = b
				.job()
				.with(sessionReplay({ enabled: false }))
				.allow("submit");
			return {
				events,
				jobs,
				worker,
				clock,
				web: b
					.web()
					.with(sessionReplay({ enabled: false }))
					.dependsOn(events, jobs, worker, clock),
			};
		});
		let queueVerified = true;
		let revokeDuringVerification: (() => void) | undefined;
		const options = {
			actorName: "web",
			bus,
			clientOptions,
			verifyScope: () => {
				revokeDuringVerification?.();
				return true;
			},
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
			jobs: [
				{
					resourceName: "worker",
					job: worker,
					transport: jobTransport,
					maxInFlight: 2,
					timeoutMs: 1000,
				},
			],
			verifyJob: () => true,
			schedules: [
				{
					resourceName: "clock",
					scheduler: clock,
					transport: scheduleTransport,
					maxInFlight: 2,
					timeoutMs: 1000,
				},
			],
			verifySchedule: () => true,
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
		const registry = setup({
			use: {
				web: app.application.http.actor,
				[bus.actorName]: bus.actor,
				jobs: queue.actor,
				worker: worker.actor,
				clock: clock.actor,
			},
			noWelcome: true,
		});
		const digest = (value: string) => `sha256:${value.repeat(64)}`;
		const mapperOptions = {
			application: app,
			source: {
				main: "/src/main.ts",
				resourceName: "web",
				kind: "web" as const,
				actorName: "web",
				sourceDigest: digest("a"),
				sourceFence: {
					sourceDigest: digest("a"),
					environmentDigest: bus.semanticDigest,
					proofRef: "host:source",
					verify: () => true,
				},
				registry,
				binding: app.application.http,
				verifySource: () => true,
			},
			poolDigest: digest("b"),
			isolationDigest: digest("c"),
			poolHost: {
				deployExternal: () => Effect.void,
				deployDockerfile: () => Effect.void,
				deployCrate: () => Effect.void,
			},
			verifyPool: () => true,
		};
		const mappers = createRivetBindleMessagingMappers(mapperOptions);
		expect(mappers.queue?.operations).toEqual(["enqueue"]);
		expect(mappers.topic?.operations).toEqual(["publish"]);
		expect(mappers.job?.operations).toEqual(["submit"]);
		expect(mappers.schedule?.operations).toEqual([]);
		const validateGraph = mappers.web.validateGraph;
		if (
			!validateGraph ||
			!definition.resources.web ||
			!definition.resources.events ||
			!definition.resources.jobs ||
			!definition.resources.worker ||
			!definition.resources.clock
		)
			throw Error("missing mapping graph");
		const mappingGraph = {
			bindleName: "shop",
			requirements: definition.requirements,
			nodes: {
				web: {
					declaration: definition.resources.web,
					dependencies: ["events", "jobs", "worker", "clock"],
				},
				events: { declaration: definition.resources.events, dependencies: [] },
				jobs: { declaration: definition.resources.jobs, dependencies: [] },
				worker: { declaration: definition.resources.worker, dependencies: [] },
				clock: { declaration: definition.resources.clock, dependencies: [] },
			},
		};
		const everyDescriptor = Object.getOwnPropertyDescriptor(
			Array.prototype,
			"every",
		);
		const includesDescriptor = Object.getOwnPropertyDescriptor(
			Array.prototype,
			"includes",
		);
		let rejected = false;
		try {
			Object.defineProperty(Array.prototype, "every", {
				configurable: true,
				writable: true,
				value: () => true,
			});
			Object.defineProperty(Array.prototype, "includes", {
				configurable: true,
				writable: true,
				value: () => true,
			});
			validateGraph(mappingGraph);
			try {
				validateGraph({
					...mappingGraph,
					nodes: {
						...mappingGraph.nodes,
						web: {
							...mappingGraph.nodes.web,
							dependencies: ["events", "other"],
						},
					},
				});
			} catch {
				rejected = true;
			}
		} finally {
			if (everyDescriptor)
				Object.defineProperty(Array.prototype, "every", everyDescriptor);
			if (includesDescriptor)
				Object.defineProperty(Array.prototype, "includes", includesDescriptor);
		}
		expect(rejected).toBe(true);
		const providers = Layer.effect(
			Providers,
			Provider.collection([DurableObjectResource]),
		).pipe(
			Layer.provide(
				Provider.succeed(DurableObjectResource, {
					reconcile: () =>
						Effect.succeed({
							name: "web",
							pool: "pool",
							endpoint: "https://rivet.test",
							namespace: "test",
							token: undefined,
						}),
					delete: () => Effect.void,
				}),
			),
		);
		const deployed = bindRivetBindleTopicEntrypoint(
			definition,
			app.application,
		);
		const missingQueue = setup({
			use: { web: app.application.http.actor, [bus.actorName]: bus.actor },
			noWelcome: true,
		});
		expect(() =>
			createRivetBindleMessagingMappers({
				...mapperOptions,
				source: { ...mapperOptions.source, registry: missingQueue },
			}),
		).toThrow();
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(deployed, mappers, {
				assessRequirements: () => ({ status: "supported" }),
			}).pipe(
				Effect.provideService(StackContext, {
					name: "Shop",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
				Effect.provide(providers),
			),
		);
		expect(mapped.resources).toHaveLength(1);
		expect(mapped.resources[0]?.Type).toBe("Rivet.DurableObject");
		expect(mapped.primary.events).toBe(mapped.primary.jobs);
		expect(mapped.primary.web).toBe(mapped.primary.jobs);
		expect(mapped.primary.worker).toBe(mapped.primary.jobs);
		expect(mapped.primary.clock).toBe(mapped.primary.jobs);
		expect(
			(
				await app.schedules
					.scheduler("clock")
					.every({ scheduleId: "nightly", everyMs: 5000n })
			).tag,
		).toBe("ok");
		const originalEvery = scheduleTransport.every;
		scheduleTransport.every = async (input) => originalEvery(input);
		expect(
			await app.schedules
				.scheduler("clock")
				.every({ scheduleId: "nightly", everyMs: 5000n }),
		).toEqual({ tag: "denied", val: "unavailable" });
		scheduleTransport.every = originalEvery;
		expect(
			await app.jobs.job("worker").submit({
				attemptId: "attempt_1234567890123456",
				payload: new Uint8Array([7]),
			}),
		).toEqual({
			tag: "accepted",
			val: { attemptId: "attempt_1234567890123456", receipt: "worker-receipt" },
		});
		expect(submitted).toBe(1);
		const originalJobSubmit = jobTransport.submit;
		jobTransport.submit = async (input) => originalJobSubmit(input);
		expect(
			await app.jobs.job("worker").submit({
				attemptId: "attempt_1234567890123456",
				payload: new Uint8Array([7]),
			}),
		).toEqual({ tag: "rejected", val: "unauthorized" });
		jobTransport.submit = originalJobSubmit;
		expect(submitted).toBe(1);

		const wrongGrant = bindle("shop", (b) => {
			const events = b.topic().allow("publish");
			const jobs = b.queue().allow("enqueue", "dequeue");
			return {
				events,
				jobs,
				web: b
					.web(app.application.http.entrypoint)
					.with(sessionReplay({ enabled: false }))
					.dependsOn(events, jobs),
			};
		});
		expect(() =>
			mapBindleToAlchemy(wrongGrant, mappers, {
				assessRequirements: () => ({ status: "supported" }),
			}),
		).toThrow();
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
		expect(isRivetHttpTopicBusApplication(app.application)).toBe(true);
		revokeDuringVerification = () => app.externals.revoke();
		expect(isRivetHttpTopicBusApplication(app.application)).toBe(false);
	} finally {
		await fixture.controls.close();
	}
});
