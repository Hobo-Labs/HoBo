/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-runtime-typeof -- This adapter validates externally supplied structural options. */
import { types } from "node:util";
import { AlchemyIacError } from "@hobo/iac-alchemy";
import {
	type BindleRemoteQueueClaim,
	compileBindleQueueGrants,
	createBindleRemoteQueueWitHost,
} from "@hobo/runtime/bindle-queue-host";
import { compileBindleTopicGrants } from "@hobo/runtime/durable-messaging-host";
import type { DurableQueueWitHost } from "@hobo/runtime/durable-queue-host";
import {
	isRivetDurableQueueBinding,
	isRivetDurableTopicBusBinding,
	type RivetDurableQueueBinding,
} from "@hobo/runtime-rivet";
import {
	appendBounded,
	everyBounded,
	findBounded,
	includesBounded,
	mapBounded,
	someBounded,
} from "./rivet-bounded-array.js";
import {
	createRivetBindleTopicBusApplication,
	isRivetHttpTopicBusApplication,
	type RivetBindleTopicBusApplicationOptions,
	type RivetHttpTopicBusApplication,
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

export interface RivetBindleMessagingApplication {
	readonly application: RivetHttpTopicBusApplication;
	readonly queues: ReturnType<typeof createBindleRemoteQueueWitHost>;
}
export interface RivetBindleMessagingCapture {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly topics: ReturnType<typeof compileBindleTopicGrants>;
	readonly queues: readonly {
		readonly resourceName: string;
		readonly queue: RivetDurableQueueBinding;
	}[];
}
const applications = new WeakMap<
	RivetBindleMessagingApplication,
	RivetBindleMessagingCapture
>();
export function inspectRivetBindleMessagingApplication(
	input: RivetBindleMessagingApplication,
): RivetBindleMessagingCapture | undefined {
	try {
		const captured = applications.get(input);
		if (
			!captured ||
			!isRivetHttpTopicBusApplication(input.application) ||
			!everyBounded(captured.queues, (entry) =>
				isRivetDurableQueueBinding(entry.queue),
			)
		)
			return undefined;
		return captured;
	} catch {
		return undefined;
	}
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
		someBounded(
			keys,
			(key) =>
				typeof key !== "string" ||
				(!includesBounded(required, key) && !includesBounded(optional, key)),
		) ||
		someBounded(required, (key) => !includesBounded(keys, key))
	)
		invalid();
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i];
		if (key === undefined) invalid();
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor?.enumerable !== true || !Object.hasOwn(descriptor, "value"))
			invalid();
	}
}

export function createRivetBindleMessagingApplication(
	options: RivetBindleMessagingOptions,
): RivetBindleMessagingApplication {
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
	if (
		typeof topicOptions.bindle !== "object" ||
		topicOptions.bindle === null ||
		types.isProxy(topicOptions.bindle)
	)
		return invalid();
	ownRecord(topicOptions.bindle, [
		"bindleName",
		"applicationName",
		"resources",
		"edges",
		"bindings",
	]);
	const grants = compileBindleQueueGrants(topicOptions.bindle);
	const topicGrants = compileBindleTopicGrants({
		applicationName: topicOptions.bindle.applicationName,
		resources: topicOptions.bindle.resources,
		edges: topicOptions.bindle.edges,
		bindings: topicOptions.bindle.bindings,
	});
	if (grants.length !== queues.length) return invalid();
	const actors = [topicOptions.actorName, topicOptions.bus.actorName];
	const captured = mapBounded(queues, (item) => {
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
			includesBounded(actors, item.queue.actorName)
		)
			return invalid();
		const grant = findBounded(
			grants,
			(entry) => entry.resourceName === item.resourceName,
		);
		if (
			!grant ||
			grant.allow.length !== item.queue.allow.length ||
			!everyBounded(grant.allow, (verb) =>
				includesBounded(item.queue.allow, verb),
			)
		)
			return invalid();
		appendBounded(actors, item.queue.actorName);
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
			const binding = findBounded(
				captured,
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
	const result = Object.freeze({ application: bound, queues: host });
	applications.set(
		result,
		Object.freeze({
			bindleName: topicOptions.bindle.bindleName,
			applicationName: topicOptions.bindle.applicationName,
			topics: topicGrants,
			queues: Object.freeze(
				mapBounded(captured, ({ resourceName, queue }) =>
					Object.freeze({ resourceName, queue }),
				),
			),
		}),
	);
	return result;
}
/* oxlint-enable anti-slop/no-object-parameters, anti-slop/no-runtime-typeof */
