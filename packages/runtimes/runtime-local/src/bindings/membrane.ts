/**
 * `ctx.bindings` runtime typed-client membrane — the `init`-phase half of
 * bindings-are-the-SDK on the LOCAL lane (ADR-0157 binding resolution,
 * ADR-0158 phases).
 *
 * At component activation each raw request crosses `parseBindingRequest`
 * once, then the resolved `CapabilityBinding` plus the connectivity
 * implementation chosen for it are materialized, exactly once, into one
 * frozen client per alias. A client exposes only operations the program asked
 * for AND `.allow()` granted (directly or as a documented sub-operation);
 * anything else is a plan-phase contradiction and fails closed, as does an
 * engine that advertises an operation it does not implement.
 *
 * No control-plane event is emitted per activation (ADR-0158 §5): the
 * membrane has no event sink by construction. No provider SDK is imported.
 */
import type { CapabilityBinding } from "@hobo/bindings";
import type { Queue } from "@hobo/core";
import {
	BindingAliasDuplicateError,
	BindingEngineUnavailableError,
	BindingGranularityError,
	BindingOperationUnknownError,
	BindingProjectionError,
} from "./errors.js";
import {
	type BindingRequestInput,
	type ParsedBindingRequest,
	type ParsedConnectivity,
	parseBindingRequest,
	type QueueOperation,
} from "./parse-request.js";

/** Operation-narrowed, frozen client: exactly the requested `Queue` members. */
export type BindingClient<Op extends QueueOperation = QueueOperation> =
	Readonly<Pick<Queue, Op>>;

/**
 * Honest host-side erasure of {@link BindingClient}: the component host
 * cannot know which operations a given alias was activated with, so a
 * handler sees every member as optional. Precise per-alias narrowing lives
 * on {@link ActivatedBindings} (the membrane's `activate()` result).
 */
export type ErasedBindingClient = Readonly<Partial<Queue>>;

/** `ctx.bindings` as the component host stores and exposes it. */
export type ErasedBindings = Readonly<Record<string, ErasedBindingClient>>;

export interface BindingEngineInput {
	readonly alias: string;
	readonly binding: CapabilityBinding;
	readonly connectivity: ParsedConnectivity;
	readonly operations: readonly QueueOperation[];
}

/** A local product's client surface for one capability profile. */
export interface LocalBindingEngine {
	readonly capabilityProfileRef: string;
	/** Every operation the engine serves → the `.allow()` verbs it needs. */
	readonly grants: Readonly<Partial<Record<QueueOperation, readonly string[]>>>;
	/** Build the client; the membrane verifies and narrows it. */
	create(input: BindingEngineInput): Partial<Queue>;
}

/** `ctx.bindings` for requests `R`: each alias → client of exactly its ops. */
export type ActivatedBindings<R extends readonly BindingRequestInput[]> = {
	readonly [E in R[number] as E["alias"]]: BindingClient<
		E["operations"][number]
	>;
};

export interface BindingsMembrane {
	activate<const R extends readonly BindingRequestInput[]>(
		requests: R,
	): Promise<{ readonly bindings: ActivatedBindings<R> }>;
}

export function createBindingsMembrane(options: {
	readonly engines: readonly LocalBindingEngine[];
}): BindingsMembrane {
	const engines = new Map(
		options.engines.map((e) => [e.capabilityProfileRef, e] as const),
	);

	return Object.freeze({
		async activate<const R extends readonly BindingRequestInput[]>(
			requests: R,
		) {
			const seen = new Map<string, BindingClient>();
			for (const raw of requests) {
				const request = parseBindingRequest(raw);
				if (seen.has(request.alias)) {
					throw new BindingAliasDuplicateError(request.alias);
				}
				seen.set(request.alias, construct(request, engines));
			}
			// Null-prototype accumulator: no alias can reach Object.prototype.
			const clients: Record<string, BindingClient> = Object.create(null);
			for (const [alias, client] of seen) clients[alias] = client;
			// SAFETY: `clients` holds one construct()-verified client per request
			// alias, narrowed to exactly that request's operations.
			const bindings = Object.freeze(clients) as ActivatedBindings<R>;
			return Object.freeze({ bindings });
		},
	});
}

/**
 * Copy one requested operation, failing closed when the engine advertises
 * `op` but its client omits it. The engine contract returns `Partial<Queue>`,
 * so a missing member is the only drift expressible without an engine-side
 * cast; that is what is refused.
 */
function copyImplemented<Op extends QueueOperation>(
	target: Partial<Queue>,
	full: Partial<Queue>,
	op: Op,
	profileRef: string,
	alias: string,
): void {
	const member = full[op];
	if (member === undefined) {
		throw new BindingEngineUnavailableError(
			`engine for ${profileRef} advertises "${op}" but does not implement it (alias "${alias}")`,
		);
	}
	target[op] = member;
}

function construct(
	request: ParsedBindingRequest,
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
	const surface = (op: QueueOperation) => engine.grants[op];
	const unknown = request.operations.filter((op) => !surface(op));
	if (unknown.length > 0) {
		throw new BindingOperationUnknownError(
			`alias "${alias}" requests ${unknown.join(", ")}, not in the ${binding.capabilityProfileRef} client surface`,
		);
	}
	const wider = request.operations.filter((op) =>
		(surface(op) ?? []).some((verb) => !request.allow.includes(verb)),
	);
	if (wider.length > 0) {
		throw new BindingGranularityError(
			`alias "${alias}" requests ${wider.join(", ")} outside .allow([${request.allow.join(", ")}])`,
		);
	}
	const full = engine.create({
		alias,
		binding,
		connectivity,
		operations: request.operations,
	});
	const narrowed: Partial<Queue> = {};
	for (const op of request.operations) {
		copyImplemented(narrowed, full, op, binding.capabilityProfileRef, alias);
	}
	// SAFETY: every requested op was copied only after the implemented check;
	// the object carries no other key.
	return Object.freeze(narrowed) as BindingClient;
}
