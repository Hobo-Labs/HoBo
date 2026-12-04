import {
	type AtomicTopicPortOptions,
	createAtomicTopicPort,
} from "@hobo/runtime-core/atomic-topic-port";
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
