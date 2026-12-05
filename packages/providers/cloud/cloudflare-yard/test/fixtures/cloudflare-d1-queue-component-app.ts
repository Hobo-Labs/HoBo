import {
	DURABLE_QUEUE_MAX_LIMITS,
	DURABLE_QUEUE_WIT_INTERFACE,
} from "@hobo/core";
import {
	type BindleQueueAsyncImports,
	instantiateBindleQueueAsync,
} from "@hobo/runtime-core/bindle-queue-component";
import {
	type CloudflareD1QueueDatabase,
	createCloudflareD1QueueScope,
} from "../../src/cloudflare-d1-queue.js";

export function createProbe(
	instantiate: (
		load: (name: string) => WebAssembly.Module,
		imports: BindleQueueAsyncImports,
	) => Promise<{ run(): Promise<string> }>,
	modules: Readonly<Record<string, WebAssembly.Module>>,
	digest: string,
) {
	return {
		async fetch(_request: Request, env: { DB: CloudflareD1QueueDatabase }) {
			const database = env.DB;
			const scope = createCloudflareD1QueueScope({
				graph: {
					bindleName: "shop",
					applicationName: "web",
					resources: {
						web: {
							name: "web",
							kind: "application",
							declaredAllow: [],
							dependsOn: ["queue"],
						},
						jobs: {
							name: "jobs",
							kind: "queue",
							declaredAllow: ["enqueue"],
							dependsOn: [],
						},
					},
					edges: [{ from: "web", to: "jobs" }],
				},
				resourceName: "jobs",
				database,
				queueKey: "jobs",
				limits: {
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
				},
				maxInFlight: 2,
				timeoutMs: 10_000,
				now: () => 1000,
				verify: (claim) =>
					claim.database === database && claim.queueKey === "jobs",
			});
			try {
				const factory = (imports: BindleQueueAsyncImports) =>
					instantiate((name) => {
						const module = modules[name];
						if (!module) throw new Error(`missing core module: ${name}`);
						return module;
					}, imports);
				const component = {
					digest,
					imports: [DURABLE_QUEUE_WIT_INTERFACE],
					instantiate: factory,
				};
				const started = await instantiateBindleQueueAsync(scope.queue, {
					component,
					verify: (candidate, host) =>
						candidate.digest === digest &&
						candidate.instantiate === factory &&
						host === scope.queue,
				});
				if (started.status !== "started")
					throw new Error(`component startup: ${started.status}`);
				return new Response(await started.value.run());
			} finally {
				scope.revoke();
			}
		},
	};
}
