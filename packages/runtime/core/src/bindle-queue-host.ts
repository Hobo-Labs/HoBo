import { types } from "node:util";
import type { DurableQueue } from "@hobo/core";
import {
	createDurableQueueWitHost,
	type DurableQueueHostOptions,
	type DurableQueueWitHost,
} from "./durable-queue-host.js";
import { createRemoteDurableQueueWitHost } from "./remote-durable-queue-host.js";

export type BindleQueueOperation = "enqueue" | "dequeue";
export interface BindleQueueGrant {
	readonly resourceName: string;
	readonly allow: readonly BindleQueueOperation[];
}
export interface BindleQueueGraph {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly resources: Readonly<
		Record<
			string,
			{
				readonly kind: string;
				readonly name: string;
				readonly declaredAllow: readonly string[];
				readonly dependsOn: readonly string[];
			}
		>
	>;
	readonly edges: readonly { readonly from: string; readonly to: string }[];
}
export interface BindleQueueBinding {
	readonly resourceName: string;
	readonly port: DurableQueue;
	readonly limits: unknown;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
}
export interface BindleQueueClaim {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly grant: BindleQueueGrant;
	readonly port: DurableQueue;
	readonly request: Parameters<DurableQueueHostOptions["authorize"]>[0];
}
export interface BindleRemoteQueueBinding
	extends Omit<BindleQueueBinding, "port"> {
	readonly port: DurableQueueWitHost;
}
export interface BindleRemoteQueueClaim extends Omit<BindleQueueClaim, "port"> {
	readonly port: DurableQueueWitHost;
}

function invalid(): never {
	throw new TypeError("bindle_queue.invalid_binding");
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-object-parameters, anti-slop/no-unknown-returns -- The graph is an external structural input. */
function record(value: unknown): Record<string, unknown> {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		Array.isArray(value)
	)
		return invalid();
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return invalid();
	return value as Record<string, unknown>;
}
function field(value: object, key: string): unknown {
	const item = Object.getOwnPropertyDescriptor(value, key);
	if (!item || !Object.hasOwn(item, "value") || !item.enumerable)
		return invalid();
	return item.value;
}
function name(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > 128 ||
		/[\p{Cc}]/u.test(value) ||
		Buffer.byteLength(value, "utf8") > 128
	)
		return invalid();
	return value;
}
function list(value: unknown, maximum: number): readonly unknown[] {
	if (
		!Array.isArray(value) ||
		types.isProxy(value) ||
		Object.getPrototypeOf(value) !== Array.prototype ||
		value.length > maximum ||
		Reflect.ownKeys(value).length !== value.length + 1
	)
		return invalid();
	const result: unknown[] = [];
	for (let i = 0; i < value.length; i++) result.push(field(value, String(i)));
	return result;
}

export function compileBindleQueueGrants(
	graph: BindleQueueGraph,
): readonly BindleQueueGrant[] {
	const root = record(graph);
	name(field(root, "bindleName"));
	const applicationName = name(field(root, "applicationName"));
	const resources = record(field(root, "resources"));
	const keys = Reflect.ownKeys(resources);
	if (keys.length > 256 || keys.some((key) => typeof key !== "string"))
		return invalid();
	const captured = new Map<
		string,
		{ kind: string; allow: readonly string[]; dependsOn: readonly string[] }
	>();
	for (const key of keys) {
		if (typeof key !== "string") return invalid();
		name(key);
		const resource = record(field(resources, key));
		if (field(resource, "name") !== key) return invalid();
		const kind = name(field(resource, "kind"));
		const allow = list(field(resource, "declaredAllow"), 256).map(name);
		const dependsOn = list(field(resource, "dependsOn"), 256).map(name);
		if (new Set(allow).size !== allow.length) return invalid();
		captured.set(key, { kind, allow, dependsOn });
	}
	const application = captured.get(applicationName);
	if (!application || application.kind === "queue") return invalid();
	const selected = new Set<string>();
	for (const item of list(field(root, "edges"), 1024)) {
		const edge = record(item);
		const from = name(field(edge, "from"));
		const to = name(field(edge, "to"));
		if (from !== applicationName) continue;
		const target = captured.get(to);
		if (!target && to.startsWith("connector:")) continue;
		if (!target) return invalid();
		if (target.kind === "queue") {
			if (selected.has(to)) return invalid();
			selected.add(to);
		}
	}
	if (
		application.dependsOn.filter((kind) => kind === "queue").length !==
		selected.size
	)
		return invalid();
	const grants: BindleQueueGrant[] = [];
	for (const resourceName of [...selected].sort()) {
		const resource = captured.get(resourceName);
		if (resource === undefined) return invalid();
		if (
			resource.dependsOn.length !== 0 ||
			resource.allow.length === 0 ||
			resource.allow.some((op) => op !== "enqueue" && op !== "dequeue")
		)
			return invalid();
		grants.push(
			Object.freeze({
				resourceName,
				allow: Object.freeze([...resource.allow] as BindleQueueOperation[]),
			}),
		);
	}
	return Object.freeze(grants);
}

export function createBindleQueueWitHost(
	graph: BindleQueueGraph,
	bindings: readonly BindleQueueBinding[],
	options: {
		readonly now: () => number;
		readonly verify: (claim: BindleQueueClaim) => boolean | Promise<boolean>;
	},
): {
	readonly grants: readonly BindleQueueGrant[];
	readonly queue: (name: string) => DurableQueueWitHost;
	readonly revoke: () => void;
} {
	return createQueueHosts(graph, bindings, options, createDurableQueueWitHost);
}

export function createBindleRemoteQueueWitHost(
	graph: BindleQueueGraph,
	bindings: readonly BindleRemoteQueueBinding[],
	options: {
		readonly now: () => number;
		readonly verify: (
			claim: BindleRemoteQueueClaim,
		) => boolean | Promise<boolean>;
	},
): {
	readonly grants: readonly BindleQueueGrant[];
	readonly queue: (name: string) => DurableQueueWitHost;
	readonly revoke: () => void;
} {
	return createQueueHosts(
		graph,
		bindings,
		options,
		createRemoteDurableQueueWitHost,
	);
}

function createQueueHosts<Port extends DurableQueue | DurableQueueWitHost>(
	graph: BindleQueueGraph,
	bindings: readonly {
		readonly resourceName: string;
		readonly port: Port;
		readonly limits: unknown;
		readonly maxInFlight: number;
		readonly timeoutMs: number;
	}[],
	options: {
		readonly now: () => number;
		readonly verify: (claim: {
			readonly bindleName: string;
			readonly applicationName: string;
			readonly grant: BindleQueueGrant;
			readonly port: Port;
			readonly request: Parameters<DurableQueueHostOptions["authorize"]>[0];
		}) => boolean | Promise<boolean>;
	},
	create: (port: Port, options: DurableQueueHostOptions) => DurableQueueWitHost,
): {
	readonly grants: readonly BindleQueueGrant[];
	readonly queue: (name: string) => DurableQueueWitHost;
	readonly revoke: () => void;
} {
	const grants = compileBindleQueueGrants(graph);
	const root = record(graph);
	const bindleName = name(field(root, "bindleName"));
	const applicationName = name(field(root, "applicationName"));
	const config = record(options);
	const now = field(config, "now");
	const verify = field(config, "verify");
	if (
		typeof now !== "function" ||
		types.isProxy(now) ||
		typeof verify !== "function" ||
		types.isProxy(verify)
	)
		return invalid();
	const entries = list(bindings, 256);
	if (entries.length !== grants.length) return invalid();
	const byName = new Map<string, DurableQueueWitHost>();
	const ports = new Set<Port>();
	let active = true;
	for (const item of entries) {
		const binding = record(item);
		const resourceName = name(field(binding, "resourceName"));
		const grant = grants.find((value) => value.resourceName === resourceName);
		const port = field(binding, "port");
		if (
			!grant ||
			byName.has(resourceName) ||
			typeof port !== "object" ||
			port === null ||
			types.isProxy(port) ||
			ports.has(port as Port)
		)
			return invalid();
		ports.add(port as Port);
		const queue = create(port as Port, {
			limits: field(binding, "limits"),
			maxInFlight: field(binding, "maxInFlight") as number,
			timeoutMs: field(binding, "timeoutMs") as number,
			now: now as () => number,
			authorize: async (request) => {
				const required = request.method === "enqueue" ? "enqueue" : "dequeue";
				if (
					!active ||
					(request.method !== "limits" && !grant.allow.includes(required))
				)
					return false;
				try {
					const permitted = await verify(
						Object.freeze({
							bindleName,
							applicationName,
							grant,
							port: port as Port,
							request,
						}),
					);
					return active && permitted === true;
				} catch {
					return false;
				}
			},
		});
		byName.set(resourceName, queue);
	}
	return Object.freeze({
		grants,
		queue(resourceName: string) {
			const queue = byName.get(resourceName);
			if (!queue) return invalid();
			return queue;
		},
		revoke() {
			active = false;
		},
	});
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-object-parameters, anti-slop/no-unknown-returns */
