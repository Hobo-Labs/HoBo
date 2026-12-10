import { durableMessagingOperation } from "@hobo/core";
import {
	createBindleTopicWitHost,
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
	DURABLE_MESSAGING_WIT_INTERFACE,
	type DurableMessagingAsyncImports,
	instantiateDurableMessagingAsync,
} from "@hobo/runtime-core/durable-messaging-host";
import type { CloudflareD1QueueDatabase } from "../../src/cloudflare-d1-queue.js";
import { createCloudflareD1TopicBusPort } from "../../src/cloudflare-d1-topic-bus-runtime.js";

export function createProbe(
	instantiate: (
		load: (name: string) => WebAssembly.Module,
		imports: DurableMessagingAsyncImports,
	) => Promise<{ run(): Promise<string> }>,
	modules: Readonly<Record<string, WebAssembly.Module>>,
	digest: string,
) {
	return {
		async fetch(_request: Request, env: { DB: CloudflareD1QueueDatabase }) {
			const database = env.DB;
			const port = createCloudflareD1TopicBusPort({
				database,
				busKey: "topics",
				scope: { tenant: "tenant", instance: "shop" },
				semanticDigest: `sha256:${"a".repeat(64)}`,
				topic: "orders",
				additionalTopics: ["dead"],
				now: () => 1000,
				authorize: () => true,
			}).port;
			const provisioned = await port.ensureTopic({
				topic: "orders",
				operation: durableMessagingOperation(10000, "0000000000000001"),
			});
			if (provisioned.status !== "committed")
				throw new Error("topic provisioning failed");
			const scope = createBindleTopicWitHost(
				port,
				{
					bindleName: "shop",
					applicationName: "web",
					resources: {
						web: {
							name: "web",
							kind: "application",
							declaredAllow: [],
							dependsOn: ["topic"],
						},
						orders: {
							name: "orders",
							kind: "topic",
							declaredAllow: ["publish"],
							dependsOn: [],
						},
					},
					edges: [{ from: "web", to: "orders" }],
					bindings: [
						{ resourceName: "orders", topic: "orders", subscriptions: [] },
					],
				},
				{
					lifecycle: createDurableMessagingLifecycle(),
					limitsGrant: createDurableMessagingLimitsGrant(),
					verify: (claim) => claim.port === port,
				},
			);
			try {
				const factory = (imports: DurableMessagingAsyncImports) =>
					instantiate((name) => {
						const module = modules[name];
						if (!module) throw new Error(`missing core module: ${name}`);
						return module;
					}, imports);
				const component = {
					digest,
					imports: [DURABLE_MESSAGING_WIT_INTERFACE],
					instantiate: factory,
				};
				const started = await instantiateDurableMessagingAsync(scope.host, {
					component,
					verify: (candidate, host) =>
						candidate.digest === digest &&
						candidate.instantiate === factory &&
						host === scope.host,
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
