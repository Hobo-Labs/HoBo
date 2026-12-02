/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-runtime-typeof -- This adapter validates externally supplied structural options. */
import { types } from "node:util";
import { AlchemyIacError } from "@hobo/iac-alchemy";
import {
	type BindleRemoteQueueClaim,
	compileBindleQueueGrants,
	createBindleRemoteQueueWitHost,
} from "@hobo/runtime/bindle-queue-host";
import type { DurableQueueWitHost } from "@hobo/runtime/durable-queue-host";
import {
	isRivetDurableQueueBinding,
	isRivetDurableTopicBusBinding,
	type RivetDurableQueueBinding,
} from "@hobo/runtime-rivet";
import {
	createRivetBindleTopicBusApplication,
	type RivetBindleTopicBusApplicationOptions,
} from "./rivet-http-topic-bus.js";

export interface RivetBindleQueueTransport {
	readonly resourceName: string;
	readonly queue: RivetDurableQueueBinding;
	readonly transport: DurableQueueWitHost;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
}
export interface RivetBindleMessagingOptions
	extends Omit<RivetBindleTopicBusApplicationOptions, "application"> {
	readonly queues: readonly RivetBindleQueueTransport[];
	readonly now: () => number;
	readonly verifyQueue: (
		claim: BindleRemoteQueueClaim & {
			readonly queue: RivetDurableQueueBinding;
		},
	) => boolean | Promise<boolean>;
	readonly application: (
		topics: Parameters<RivetBindleTopicBusApplicationOptions["application"]>[0],
		queues: ReturnType<typeof createBindleRemoteQueueWitHost>,
	) => (request: Request) => Response | Promise<Response>;
}

function invalid(): never {
	throw new AlchemyIacError(
		"RIVET_SOURCE_INVALID",
		"the Bindle queue bindings do not match the application",
	);
}

function ownRecord(
	value: object,
	required: readonly string[],
	optional: readonly string[] = [],
): void {
	if (
		types.isProxy(value) ||
		Array.isArray(value) ||
		(Object.getPrototypeOf(value) !== Object.prototype &&
			Object.getPrototypeOf(value) !== null)
	)
		invalid();
	const keys = Reflect.ownKeys(value);
	if (
		keys.some(
			(key) =>
				typeof key !== "string" ||
				(!required.includes(key) && !optional.includes(key)),
		) ||
		required.some((key) => !keys.includes(key))
	)
		invalid();
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor?.enumerable !== true || !Object.hasOwn(descriptor, "value"))
			invalid();
	}
}

export function createRivetBindleMessagingApplication(
	options: RivetBindleMessagingOptions,
) {
	if (typeof options !== "object" || options === null || types.isProxy(options))
		return invalid();
	ownRecord(
		options,
		[
			"actorName",
			"bus",
			"clientOptions",
			"verifyScope",
			"authorize",
			"bindle",
			"operations",
			"hostOptions",
			"application",
			"queues",
			"now",
			"verifyQueue",
		],
		["authorizationTimeoutMs"],
	);
	if (
		!Array.isArray(options.queues) ||
		types.isProxy(options.queues) ||
		options.queues.length > 256 ||
		typeof options.verifyQueue !== "function" ||
		types.isProxy(options.verifyQueue) ||
		typeof options.application !== "function" ||
		types.isProxy(options.application)
	)
		return invalid();
	if (
		Object.getPrototypeOf(options.queues) !== Array.prototype ||
		Reflect.ownKeys(options.queues).length !== options.queues.length + 1
	)
		return invalid();
	for (let i = 0; i < options.queues.length; i++) {
		const descriptor = Object.getOwnPropertyDescriptor(
			options.queues,
			String(i),
		);
		if (descriptor?.enumerable !== true || !Object.hasOwn(descriptor, "value"))
			return invalid();
	}
	const { queues, now, verifyQueue, application, ...topicOptions } = options;
	if (!isRivetDurableTopicBusBinding(topicOptions.bus)) return invalid();
	const grants = compileBindleQueueGrants(topicOptions.bindle);
	if (grants.length !== queues.length) return invalid();
	const actors = new Set([topicOptions.actorName, topicOptions.bus.actorName]);
	const captured = queues.map((item) => {
		if (typeof item !== "object" || item === null || types.isProxy(item))
			return invalid();
		ownRecord(item, [
			"resourceName",
			"queue",
			"transport",
			"maxInFlight",
			"timeoutMs",
		]);
		if (
			!isRivetDurableQueueBinding(item.queue) ||
			actors.has(item.queue.actorName)
		)
			return invalid();
		const grant = grants.find(
			(entry) => entry.resourceName === item.resourceName,
		);
		if (
			!grant ||
			grant.allow.length !== item.queue.allow.length ||
			!grant.allow.every((verb) => item.queue.allow.includes(verb))
		)
			return invalid();
		actors.add(item.queue.actorName);
		return Object.freeze({
			resourceName: item.resourceName,
			queue: item.queue,
			port: item.transport,
			limits: item.queue.limits,
			maxInFlight: item.maxInFlight,
			timeoutMs: item.timeoutMs,
		});
	});
	const host = createBindleRemoteQueueWitHost(topicOptions.bindle, captured, {
		now,
		async verify(claim) {
			const binding = captured.find(
				(item) => item.resourceName === claim.grant.resourceName,
			);
			if (
				!binding ||
				binding.port !== claim.port ||
				!isRivetDurableQueueBinding(binding.queue)
			)
				return false;
			try {
				return (
					(await verifyQueue(
						Object.freeze({ ...claim, queue: binding.queue }),
					)) === true && isRivetDurableQueueBinding(binding.queue)
				);
			} catch {
				return false;
			}
		},
	});
	const bound = createRivetBindleTopicBusApplication({
		...topicOptions,
		application: (topics) => application(topics, host),
	});
	return Object.freeze({ application: bound, queues: host });
}
/* oxlint-enable anti-slop/no-object-parameters, anti-slop/no-runtime-typeof */
