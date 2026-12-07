/* oxlint-disable anti-slop/no-unknown-returns */
import { randomUUID } from "node:crypto";
import type { DurableObjectStorage } from "@alchemy.run/rivet";
import { bindStartedWebSocketApplication } from "@hobo/runtime-core/bindle-websocket-application";
import {
	compileBindleKvGrants,
	type BindleResourceGraph,
} from "@hobo/runtime-core/bindle-kv-grants";
import {
	createBindleKvScope,
	type AsyncKvWitHost,
	type BindleKvClaim,
} from "@hobo/runtime-core/bindle-kv-host";
import {
	instantiateBindleAsync,
	type BindleAsyncImports,
} from "@hobo/runtime-core/bindle-storage-component";
import { compileBindleWebSocketGrant } from "@hobo/runtime-core/bindle-websocket-grants";
import {
	assertWebSocketCallbackLimits,
	type WebSocketCallbackLimits,
} from "@hobo/runtime-core/websocket-component-callbacks";
import {
	createWebSocketWitHost,
	type WebSocketWitHostOptions,
} from "@hobo/runtime-core/websocket-wit-host";
import {
	createRivetDurableObjectKvPort,
	type RivetDurableObjectKvOptions,
} from "./rivet-durable-object-kv.js";

type Hosts = {
	readonly websocket: ReturnType<typeof createWebSocketWitHost>["wit"];
	readonly kv: AsyncKvWitHost;
};
type Component = {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (
		imports: BindleAsyncImports<Hosts>,
	) => unknown | Promise<unknown>;
};

export async function startRivetWebSocketKvActivation(options: {
	readonly graph: BindleResourceGraph;
	readonly resourceName: string;
	readonly storage: Pick<DurableObjectStorage, "get" | "put" | "delete">;
	readonly storageOptions: RivetDurableObjectKvOptions;
	readonly scopeLimits: {
		readonly maxInFlight: number;
		readonly timeoutMs: number;
		readonly verify: (claim: BindleKvClaim) => boolean;
	};
	readonly socketLimits: WebSocketWitHostOptions["limits"];
	readonly callbackLimits: WebSocketCallbackLimits;
	readonly component: Component;
	readonly verify: (component: Component, hosts: Readonly<Hosts>) => boolean;
	readonly startupTimeoutMs?: number;
}) {
	const socketGrant = compileBindleWebSocketGrant(options.graph);
	if (socketGrant.allow.includes("connect"))
		throw new TypeError("rivet_websocket_kv.unsupported_connect");
	const callbackLimits = Object.freeze({ ...options.callbackLimits });
	assertWebSocketCallbackLimits(callbackLimits);
	const grants = compileBindleKvGrants(options.graph);
	const grant = grants[0];
	const app = options.graph.resources[options.graph.applicationName];
	const edges = options.graph.edges.filter(
		(edge) => edge.from === options.graph.applicationName,
	);
	if (
		!grant ||
		grants.length !== 1 ||
		grant.resourceName !== options.resourceName ||
		!app ||
		app.dependsOn.length !== 1 ||
		app.dependsOn[0] !== "kv" ||
		edges.length !== 1 ||
		edges[0]?.to !== grant.resourceName
	)
		throw new TypeError("rivet_websocket_kv.unsupported_graph");
	const graph: BindleResourceGraph = Object.freeze({
		bindleName: options.graph.bindleName,
		applicationName: options.graph.applicationName,
		resources: Object.freeze({
			[options.graph.applicationName]: Object.freeze({
				name: options.graph.applicationName,
				kind: "websocket",
				declaredAllow: socketGrant.allow,
				dependsOn: Object.freeze(["kv"]),
			}),
			[grant.resourceName]: Object.freeze({
				name: grant.resourceName,
				kind: "kv",
				declaredAllow: grant.allow,
				dependsOn: Object.freeze([]),
			}),
		}),
		edges: Object.freeze([
			Object.freeze({
				from: options.graph.applicationName,
				to: grant.resourceName,
			}),
		]),
	});
	const host = createWebSocketWitHost({
		scope: randomUUID(),
		limits: options.socketLimits,
		allow: socketGrant.allow,
	});
	const port = createRivetDurableObjectKvPort(
		options.storage,
		options.storageOptions,
	);
	const kv = createBindleKvScope(
		graph,
		grant.resourceName,
		port,
		options.scopeLimits,
	);
	try {
		const start = await instantiateBindleAsync(
			{ websocket: host.wit, kv: kv.wit },
			{
				component: options.component,
				verify: options.verify,
				timeoutMs: options.startupTimeoutMs ?? 30_000,
			},
		);
		const result = bindStartedWebSocketApplication(host, start, callbackLimits);
		if (result.status !== "started") {
			host.retire();
			kv.revoke();
			return result;
		}
		return { ...result, host } as const;
	} catch (error) {
		host.retire();
		kv.revoke();
		throw error;
	}
}
