import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import { createRivetDurableQueueActor } from "@hobo/runtime-rivet";
import { setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { bindle } from "../../../../../core/bindles/src/bindle.ts";
import { sessionReplay } from "../../../../../core/bindles/src/session-replay.ts";
import {
	bindRivetBindleMessagingEntrypoint,
	createRivetBindleMessagingApplication,
} from "../../src/rivet-bindle-messaging.ts";

export const testRivetToken = "local-test-token";
export const environmentDigest = `sha256:${"d".repeat(64)}`;
const expiry = Number(process.env.HOBO_TEST_TOPIC_EXPIRY);
if (!Number.isSafeInteger(expiry))
	throw new Error("test operation expiry is missing");
const applicationKind = process.env.HOBO_TEST_APP_KIND;
if (applicationKind !== "web" && applicationKind !== "ui")
	throw new Error("test application kind must be web or ui");
export const queue = createRivetDurableQueueActor({
	actorName: "jobs",
	queueKey: "jobs",
	semanticDigest: environmentDigest,
	allow: ["enqueue"],
	limits: DURABLE_QUEUE_MAX_LIMITS,
	now: Date.now,
	maxInFlight: 2,
	timeoutMs: 5000,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
});
let queueClient;
const queueHandle = () => {
	queueClient ??= createClient({
		endpoint: process.env.RIVET_ENDPOINT,
		token: testRivetToken,
		disableMetadataLookup: true,
	});
	return queueClient.jobs.getOrCreate(["tenant-a", "jobs"]);
};
const transport = {
	limits: () => queueHandle().limits(),
	enqueue: (input) => queueHandle().enqueue(input),
	dequeue: (input) => queueHandle().dequeue(input),
	complete: (input) => queueHandle().complete(input),
	release: (input) => queueHandle().release(input),
	extendLease: (input) => queueHandle().extendLease(input),
};
const shop = bindle("shop", (b) => {
	const jobs = b.queue().allow("enqueue");
	return {
		jobs,
		web: b[applicationKind]()
			.with(sessionReplay({ enabled: false }))
			.dependsOn(jobs),
	};
});
export const composition = createRivetBindleMessagingApplication({
	mode: "topicless",
	actorName: "web",
	environmentDigest,
	verifyScope: () => true,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
	bindle: {
		bindleName: shop.name,
		applicationName: "web",
		resources: shop.resources,
		edges: shop.edges,
		bindings: [],
	},
	queues: [
		{ resourceName: "jobs", queue, transport, maxInFlight: 2, timeoutMs: 5000 },
	],
	now: Date.now,
	verifyQueue: ({ queue: actor, port }) =>
		actor === queue && port === transport,
	application: (queues) => async () => {
		const outcome = await queues.queue("jobs").enqueue({
			operation: {
				id: `v1.${expiry}.queuenonce123456`,
				expiresAtMs: BigInt(expiry),
			},
			message: {
				idempotencyKey: "order-job",
				body: new Uint8Array([1, 255]),
				attributes: [],
			},
		});
		return Response.json({ queueTag: outcome.tag });
	},
});
export const application = composition.application;
export const deployed = bindRivetBindleMessagingEntrypoint(shop, composition);
export const registry = setup({
	use: { web: application.http.actor, jobs: queue.actor },
	noWelcome: true,
	startEngine: false,
	token: testRivetToken,
	shutdown: { gracePeriodMs: 2000 },
});
