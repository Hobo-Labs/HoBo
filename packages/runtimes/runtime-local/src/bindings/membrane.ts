/**
 * `ctx.bindings` runtime typed-client membrane — the `init`-phase half of
 * bindings-are-the-SDK on the LOCAL lane (ADR-0157 binding resolution,
 * ADR-0158 phases).
 *
 * At component activation the already-resolved `CapabilityBinding` plus the
 * connectivity implementation chosen for it are materialized, exactly once,
 * into one typed client per alias. Parse-don't-validate: every request crosses
 * `parseBindingRequest` once; the clients the membrane hands out are derived,
 * frozen, and expose only operations the program asked for AND `.allow()`
 * granted. Anything else is a plan-phase contradiction and fails closed.
 *
 * No control-plane event is emitted per activation (ADR-0158 §5): the
 * membrane has no event sink by construction. No provider SDK is imported.
 */
import type {
	CapabilityBinding,
	ConnectivityImplementation,
} from "@hobo/bindings";
import { capability, type Queue } from "@hobo/core";

/** One alias → resolved binding + chosen connectivity + program/grant ops. */
export interface BindingRequest {
	readonly alias: string;
	readonly binding: CapabilityBinding;
	readonly connectivity: ConnectivityImplementation;
	/** Operations declared by `.allow()` on the resource. */
	readonly allow: readonly string[];
	/** Operations the program's client asks for. */
	readonly operations: readonly string[];
}

export interface BindingEngineInput {
	readonly alias: string;
	readonly binding: CapabilityBinding;
	readonly connectivity: ConnectivityImplementation;
	readonly operations: readonly string[];
}

/** A local product's client surface for one capability profile. */
export interface LocalBindingEngine {
	readonly capabilityProfileRef: string;
	/** Every operation the engine's client can serve. */
	readonly operations: readonly string[];
	/** Build the full client; the membrane narrows it to `operations`. */
	create(input: BindingEngineInput): BindingClient;
}

/** Local queue is the only engine with a client surface today. */
export type BindingClient = Partial<Queue>;

export type BindingClients = Readonly<Record<string, BindingClient>>;

export interface ActivatedBindings<T = BindingClients> {
	readonly bindings: T;
}

export interface BindingsMembrane {
	activate<T = BindingClients>(
		requests: readonly BindingRequest[],
	): Promise<ActivatedBindings<T>>;
}

class MembraneError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

/** Binding/connectivity pair cannot be materialized on the local lane. */
export class BindingProjectionError extends MembraneError {
	constructor(message: string) {
		super("BINDING_PROJECTION_INVALID", message);
		this.name = "BindingProjectionError";
	}
}

/** Requested client is wider than `.allow()` grants (plan-phase contradiction). */
export class BindingGranularityError extends MembraneError {
	constructor(message: string) {
		super("BINDING_GRANULARITY_CONTRADICTION", message);
		this.name = "BindingGranularityError";
	}
}

/** No local engine offers a client surface for the capability profile. */
export class BindingEngineUnavailableError extends MembraneError {
	constructor(message: string) {
		super("BINDING_ENGINE_UNAVAILABLE", message);
		this.name = "BindingEngineUnavailableError";
	}
}

/** Local queue engine: the in-memory at-least-once queue's client surface. */
export function createLocalQueueEngine(queue: Queue): LocalBindingEngine {
	return {
		capabilityProfileRef: capability.queue.atLeastOnce,
		operations: [
			"complete",
			"dequeue",
			"enqueue",
			"handle",
			"release",
			"signal",
		],
		create: () => ({
			complete: queue.complete.bind(queue),
			dequeue: queue.dequeue.bind(queue),
			enqueue: queue.enqueue.bind(queue),
			handle: queue.handle.bind(queue),
			release: queue.release.bind(queue),
			signal: queue.signal.bind(queue),
		}),
	};
}

export function createBindingsMembrane(options: {
	readonly engines: readonly LocalBindingEngine[];
}): BindingsMembrane {
	const engines = new Map(
		options.engines.map((e) => [e.capabilityProfileRef, e] as const),
	);

	return Object.freeze({
		async activate<T = BindingClients>(requests: readonly BindingRequest[]) {
			const clients: Record<string, BindingClient> = {};
			for (const request of requests) {
				if (Object.hasOwn(clients, request.alias)) {
					throw new BindingProjectionError(
						`duplicate binding alias "${request.alias}"`,
					);
				}
				clients[request.alias] = construct(request, engines);
			}
			// SAFETY: clients is built only from engine-created, operation-narrowed objects.
			return Object.freeze({ bindings: Object.freeze(clients) as T });
		},
	});
}

function construct(
	request: BindingRequest,
	engines: ReadonlyMap<string, LocalBindingEngine>,
): BindingClient {
	const { alias, binding, connectivity } = request;
	if (
		!connectivity.consumesBindingProfiles.includes(binding.bindingProfileRef)
	) {
		throw new BindingProjectionError(
			`connectivity ${connectivity.id} does not consume ${binding.bindingProfileRef} (alias "${alias}")`,
		);
	}
	if (connectivity.projection !== "in-process") {
		throw new BindingProjectionError(
			`connectivity ${connectivity.id} projects "${connectivity.projection}"; the local lane materializes only "in-process" (alias "${alias}")`,
		);
	}
	const engine = engines.get(binding.capabilityProfileRef);
	if (!engine) {
		throw new BindingEngineUnavailableError(
			`no local engine offers a client surface for ${binding.capabilityProfileRef} (alias "${alias}"); refusing to fake one`,
		);
	}
	const wider = request.operations.filter((op) => !request.allow.includes(op));
	const unknown = request.operations.filter(
		(op) => !engine.operations.includes(op),
	);
	if (wider.length > 0 || unknown.length > 0) {
		throw new BindingGranularityError(
			`alias "${alias}" requests ${[...wider, ...unknown].join(", ")} outside .allow([${request.allow.join(", ")}]) / engine surface [${engine.operations.join(", ")}]`,
		);
	}
	const full = engine.create({
		alias,
		binding,
		connectivity,
		operations: request.operations,
	});
	const narrowed: Record<string, BindingClient[keyof Queue]> = {};
	for (const op of [...request.operations].sort()) {
		// SAFETY: op was proven a member of engine.operations above.
		narrowed[op] = full[op as keyof Queue];
	}
	// SAFETY: narrowed holds only engine-provided Queue members.
	return Object.freeze(narrowed) as BindingClient;
}
