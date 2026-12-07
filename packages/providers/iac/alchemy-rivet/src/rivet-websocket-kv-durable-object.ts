/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
import { types } from "node:util";
import { DurableObject, DurableObjectState } from "@alchemy.run/rivet";
import type { PoolHost } from "@alchemy.run/rivet/Host";
import type { BindleWebSocketDefinition } from "@hobo/runtime-core/bindle-websocket-grants";
import { assertWebSocketCallbackLimits } from "@hobo/runtime-core/websocket-component-callbacks";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import {
	createRivetWebSocketDurableHandlers,
	type RivetWebSocketObservation,
} from "./rivet-websocket-durable-handlers.js";
import {
	captureRivetWebSocketComponent,
	validateRivetWebSocketReplay,
} from "./rivet-websocket-durable-object.js";
import {
	captureRivetWebSocketKvGraph,
	startRivetWebSocketKvActivation,
} from "./rivet-websocket-kv-activation.js";

type ActivationOptions = Parameters<typeof startRivetWebSocketKvActivation>[0];
function snapshot<T extends object>(value: T, keys: readonly (keyof T)[]): T {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		Reflect.ownKeys(value).length !== keys.length
	)
		throw new TypeError("rivet_websocket_kv.invalid_options");
	const copy = Object.create(null);
	for (const key of keys) {
		const field = Object.getOwnPropertyDescriptor(value, key);
		if (!field?.enumerable || !Object.hasOwn(field, "value"))
			throw new TypeError("rivet_websocket_kv.invalid_options");
		Object.defineProperty(copy, key, { value: field.value, enumerable: true });
	}
	return Object.freeze(copy) as T;
}
export function createRivetWebSocketKvDurableObject<PoolRequirements>(
	options: Omit<ActivationOptions, "graph" | "storage"> & {
		readonly id: string;
		readonly main: string;
		readonly handler?: string;
		readonly pool: Layer.Layer<PoolHost, never, PoolRequirements>;
		readonly definition: BindleWebSocketDefinition;
		readonly applicationName: string;
		readonly nextConnection: () => {
			readonly id: string;
			readonly metadata: { readonly path: string; readonly protocol?: string };
		};
		readonly observe: (observation: RivetWebSocketObservation) => void;
	},
) {
	const {
		id,
		main,
		handler,
		pool,
		definition,
		applicationName,
		nextConnection,
		observe,
	} = options;
	if (
		handler !== undefined &&
		(typeof handler !== "string" ||
			!/^[A-Za-z_$][A-Za-z0-9_$]{0,199}$/u.test(handler))
	)
		throw new TypeError("rivet_websocket.invalid_handler");
	const graph = captureRivetWebSocketKvGraph(
		{
			bindleName: definition.name,
			applicationName,
			resources: definition.resources,
			edges: definition.edges,
		},
		options.resourceName,
	);
	validateRivetWebSocketReplay(definition, applicationName);
	const activation = Object.freeze({
		resourceName: options.resourceName,
		storageOptions: snapshot(options.storageOptions, [
			"namespace",
			"maxInFlight",
			"timeoutMs",
		]),
		scopeLimits: snapshot(options.scopeLimits, [
			"maxInFlight",
			"timeoutMs",
			"verify",
		]),
		socketLimits: snapshot(options.socketLimits, [
			"connections",
			"topicsPerConnection",
			"frameBytes",
			"inFlight",
			"sendTimeoutMs",
		]),
		callbackLimits: snapshot(options.callbackLimits, ["inFlight", "timeoutMs"]),
		component: captureRivetWebSocketComponent(options.component),
		verify: options.verify,
		startupTimeoutMs: options.startupTimeoutMs ?? 30_000,
	});
	assertWebSocketCallbackLimits(activation.callbackLimits);
	const instance = Effect.gen(function* () {
		const state = yield* DurableObjectState;
		return yield* Effect.promise(async () => {
			const started = await startRivetWebSocketKvActivation({
				...activation,
				graph,
				storage: state.storage,
			});
			if (started.status !== "started")
				throw new Error(`rivet_websocket_kv.start.${started.status}`);
			return {
				...createRivetWebSocketDurableHandlers(
					started.host,
					started.callbacks,
					{ nextConnection, observe },
				),
			};
		});
	});
	return DurableObject<never>()(
		id,
		{ main, handler: handler ?? "default" },
		Effect.succeed(instance).pipe(Effect.provide(pool)),
	);
}
