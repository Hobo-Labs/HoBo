/* oxlint-disable anti-slop/no-unsafe-dictionary-type */

import { types } from "node:util";
import type { DurableQueueLimits } from "@hobo/core";
import { createAtomicDurableQueue } from "@hobo/runtime-core/atomic-durable-queue";
import {
	type BindleQueueClaim,
	type BindleQueueGraph,
	compileBindleQueueGrants,
	createBindleQueueWitHost,
} from "@hobo/runtime-core/bindle-queue-host";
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
/* oxlint-enable anti-slop/no-unsafe-dictionary-type */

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

export interface CloudflareD1QueueClaim extends BindleQueueClaim {
	readonly database: CloudflareD1QueueDatabase;
	readonly queueKey: string;
}

export function createCloudflareD1QueueScope(options: {
	readonly graph: BindleQueueGraph;
	readonly resourceName: string;
	readonly database: CloudflareD1QueueDatabase;
	readonly queueKey: string;
	readonly limits: DurableQueueLimits;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly now: () => number;
	readonly verify: (
		claim: CloudflareD1QueueClaim,
	) => boolean | Promise<boolean>;
}) {
	const {
		graph,
		resourceName,
		database,
		queueKey,
		limits,
		maxInFlight,
		timeoutMs,
		now,
		verify,
	} = options;
	/* oxlint-disable-next-line anti-slop/no-runtime-typeof */
	if (typeof verify !== "function" || types.isProxy(verify))
		throw new TypeError("cloudflare_d1_queue.invalid_verifier");
	const grants = compileBindleQueueGrants(graph);
	let grant: (typeof grants)[number] | undefined;
	for (let index = 0; index < grants.length; index++) {
		const candidate = grants[index];
		if (candidate?.resourceName === resourceName) grant = candidate;
	}
	if (!grant) throw new TypeError("cloudflare_d1_queue.invalid_binding");
	const scopedGraph: BindleQueueGraph = {
		bindleName: graph.bindleName,
		applicationName: graph.applicationName,
		resources: {
			[graph.applicationName]: {
				name: graph.applicationName,
				kind: "application",
				declaredAllow: [],
				dependsOn: ["queue"],
			},
			[resourceName]: {
				name: resourceName,
				kind: "queue",
				declaredAllow: grant.allow,
				dependsOn: [],
			},
		},
		edges: [{ from: graph.applicationName, to: resourceName }],
	};
	const store = createCloudflareD1QueueStore({ database, queueKey });
	const port = createAtomicDurableQueue({ store, limits, now });
	const scope = createBindleQueueWitHost(
		scopedGraph,
		[{ resourceName, port, limits, maxInFlight, timeoutMs }],
		{
			now,
			verify: (claim) =>
				verify(Object.freeze({ ...claim, database, queueKey })),
		},
	);
	return Object.freeze({
		queue: scope.queue(resourceName),
		revoke: scope.revoke,
	});
}
