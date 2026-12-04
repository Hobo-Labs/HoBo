import { types } from "node:util";
import {
	type AtomicTopicPortOptions,
	createAtomicTopicBusPort,
	createAtomicTopicPort,
	inspectAtomicTopicBusPort,
} from "@hobo/runtime-core/atomic-topic-port";
import {
	type BindleTopicHostClaim,
	createBindleTopicWitHost,
} from "@hobo/runtime-core/durable-messaging-host";
import {
	type CloudflareD1QueueDatabase,
	createCloudflareD1QueueStore,
} from "./cloudflare-d1-queue.js";

export function createCloudflareD1TopicBusPort(
	options: Omit<AtomicTopicPortOptions, "store"> & {
		readonly database: CloudflareD1QueueDatabase;
		readonly busKey: string;
	},
) {
	const { database, busKey, ...config } = options;
	const store = createCloudflareD1QueueStore({ database, queueKey: busKey });
	return Object.freeze({
		store,
		port: createAtomicTopicPort({ ...config, store }),
	});
}

export interface CloudflareD1TopicClaim extends BindleTopicHostClaim {
	readonly database: CloudflareD1QueueDatabase;
	readonly busKey: string;
}

export function createCloudflareD1TopicBusScope(options: {
	readonly bus: Parameters<typeof createCloudflareD1TopicBusPort>[0];
	readonly graph: Parameters<typeof createBindleTopicWitHost>[1];
	readonly host: Omit<
		Parameters<typeof createBindleTopicWitHost>[2],
		"verify" | "portMetadataGrant"
	> & {
		readonly verify: (
			claim: CloudflareD1TopicClaim,
		) => boolean | Promise<boolean>;
	};
}) {
	const { database, busKey, ...bus } = options.bus;
	const { verify, ...host } = options.host;
	/* oxlint-disable-next-line anti-slop/no-runtime-typeof */
	if (typeof verify !== "function" || types.isProxy(verify))
		throw new TypeError("cloudflare_d1_topic.invalid_verifier");
	const store = createCloudflareD1QueueStore({ database, queueKey: busKey });
	const port = createAtomicTopicBusPort({
		...bus,
		store,
	});
	const identity = inspectAtomicTopicBusPort(port);
	if (identity === undefined)
		throw new TypeError("cloudflare_d1_topic.invalid_bus");
	const scope = createBindleTopicWitHost(port, options.graph, {
		...host,
		verify: (claim) => verify(Object.freeze({ ...claim, database, busKey })),
	});
	for (let index = 0; index < scope.bindings.length; index++) {
		const binding = scope.bindings[index];
		let declared = false;
		for (let position = 0; position < identity.topics.length; position++) {
			if (identity.topics[position] === binding?.grant.topic) declared = true;
		}
		if (!declared) {
			scope.revoke();
			throw new TypeError("cloudflare_d1_topic.scope_topic_mismatch");
		}
	}
	return scope;
}
