import {
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
	DURABLE_MESSAGING_WIT_INTERFACE,
	type DurableMessagingAsyncImports,
	instantiateDurableMessagingAsync,
} from "@hobo/runtime-core/durable-messaging-host";
import { createCloudflareD1TopicWorkerHost } from "../../src/cloudflare-d1-topic-bus-runtime.js";
import {
	bindleCloudflareWorker,
	type CloudflareBindleEntrypoint,
	cloudflareBindings,
} from "../../src/cloudflare-runtime.js";

type Instantiate = (
	load: (name: string) => WebAssembly.Module,
	imports: DurableMessagingAsyncImports,
) => Promise<{ run(): Promise<string> }>;
let dependencies:
	| {
			instantiate: Instantiate;
			modules: Readonly<Record<string, WebAssembly.Module>>;
			digest: string;
	  }
	| undefined;
const entrypoint: CloudflareBindleEntrypoint = (context) => async () => {
	if (!dependencies) throw new Error("component dependencies missing");
	const { instantiate, modules, digest } = dependencies;
	const host = cloudflareBindings(context).topicWit("orders");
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
	const started = await instantiateDurableMessagingAsync(host, {
		component,
		verify: (candidate, actual) =>
			candidate.digest === digest &&
			candidate.instantiate === factory &&
			actual === host,
	});
	if (started.status !== "started")
		throw new Error(`component startup: ${started.status}`);
	return new Response(await started.value.run());
};
const annotation = {
	provider: "cloudflare",
	option: "d1-durable-topic-bus",
	config: {
		consistency: "primary",
		maxSnapshotBytes: 262_144,
		topics: ["dead", "orders"],
	},
};
export const application = {
	name: "shop",
	resources: {
		orders: {
			kind: "topic",
			name: "orders",
			stableId: "topic:orders",
			declaredAllow: ["publish"],
			dependsOn: [],
			annotations: [annotation],
		},
		dead: {
			kind: "topic",
			name: "dead",
			stableId: "topic:dead",
			declaredAllow: ["publish"],
			dependsOn: [],
			annotations: [annotation],
		},
		web: {
			kind: "web",
			name: "web",
			stableId: "web:web",
			declaredAllow: [],
			dependsOn: ["topic", "topic"],
			annotations: [
				{
					provider: "hobo",
					option: "session-replay",
					config: { enabled: false },
				},
			],
		},
	},
	edges: [
		{ from: "web", to: "orders" },
		{ from: "web", to: "dead" },
	],
	requirements: {},
	entrypoint: (name: string) => (name === "web" ? entrypoint : undefined),
};
const worker = bindleCloudflareWorker(
	application,
	"web",
	createCloudflareD1TopicWorkerHost({
		bus: {
			scope: { tenant: "tenant", instance: "shop" },
			semanticDigest: `sha256:${"a".repeat(64)}`,
			now: () => 1000,
			authorize: () => true,
		},
		busKey: () => "topics",
		subscriptions: () => [],
		host: {
			lifecycle: createDurableMessagingLifecycle(),
			limitsGrant: createDurableMessagingLimitsGrant(),
			verify: () => true,
		},
	}),
);
export default worker;
export function createProbe(
	instantiate: Instantiate,
	modules: Readonly<Record<string, WebAssembly.Module>>,
	digest: string,
) {
	dependencies = { instantiate, modules, digest };
	return worker;
}
