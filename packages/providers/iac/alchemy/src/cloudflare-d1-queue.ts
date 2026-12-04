import { createSqliteAtomicQueueStore } from "@hobo/runtime-core/sqlite-atomic-queue-store";

export interface CloudflareD1QueueDatabase {
	prepare(query: string): {
		bind(...values: unknown[]): {
			all(): Promise<{
				readonly success: boolean;
				readonly results: readonly Record<string, unknown>[];
			}>;
		};
	};
}

export function createCloudflareD1QueueStore(options: {
	readonly database: CloudflareD1QueueDatabase;
	readonly queueKey: string;
}) {
	const { database, queueKey } = options;
	return createSqliteAtomicQueueStore({
		queueKey,
		database: {
			async execute(query, ...values) {
				const bindings = values.map((value) =>
					value instanceof Uint8Array ? Array.from(value) : value,
				);
				const result = await database
					.prepare(query)
					.bind(...bindings)
					.all();
				if (!result.success || !Array.isArray(result.results))
					throw new Error("cloudflare_d1_queue.unavailable");
				return result.results;
			},
		},
	});
}
