import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { bindle, sessionReplay } from "@hobo/bindles";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import * as Provider from "alchemy/Provider";
import { Self } from "alchemy/Self";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it, vi } from "vitest";
import {
	createRivetWebSocketKvDurableObject,
	type RivetWebSocketKvBinding,
} from "../src/rivet-websocket-durable-object.js";
import { createRivetWebSocketKvBindleMappers } from "../src/rivet-websocket-kv-bindle-mapper.js";

function setup() {
	const entrypoint = () => ({});
	const definition = bindle("chat", (b) => {
		const store = b.kv().allow("get", "set");
		return {
			websocket: b
				.websocket(entrypoint)
				.allow("accept", "send")
				.with(sessionReplay({ enabled: false }))
				.dependsOn(store),
			store,
		};
	});
	const pool = Layer.effect(
		PoolHost,
		Effect.gen(function* () {
			const self = yield* Self;
			const register: (
				deploy: () => Effect.Effect<void>,
			) => Effect.Effect<void> = Object.getOwnPropertyDescriptor(
				self,
				"registerPool",
			)?.value;
			yield* register(() => Effect.void);
			return {
				deployExternal: () => Effect.void,
				deployCrate: () => Effect.void,
			};
		}),
	);
	const object = createRivetWebSocketKvDurableObject({
		id: "websocket",
		main: "/src/chat.ts",
		definition,
		applicationName: "websocket",
		resourceName: "store",
		pool,
		storageOptions: {
			namespace: "chat:store",
			maxInFlight: 2,
			timeoutMs: 1000,
		},
		scopeLimits: { maxInFlight: 2, timeoutMs: 1000, verify: () => true },
		socketLimits: {
			connections: 2,
			topicsPerConnection: 2,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		callbackLimits: { inFlight: 2, timeoutMs: 1000 },
		component: {
			digest: `sha256:${"a".repeat(64)}`,
			imports: ["hobo:websocket/sockets@0.1.0", "hobo:keyvalue/store@0.1.0"],
			instantiate: async () => ({}),
		},
		verify: () => true,
		nextConnection: () => ({ id: "one", metadata: { path: "/" } }),
		observe: () => {},
	});
	const verifyBinding = vi.fn(
		({ kv }: { readonly kv: RivetWebSocketKvBinding | undefined }) =>
			kv?.namespace === "chat:store" &&
			kv.storageOptions.timeoutMs === 1000 &&
			kv.scopeLimits.maxInFlight === 2,
	);
	const mappers = createRivetWebSocketKvBindleMappers({
		object,
		definition,
		sourceFence: {
			sourceDigest: `sha256:${"b".repeat(64)}`,
			environmentDigest: `sha256:${"c".repeat(64)}`,
			proofRef: "host:source",
			verify: () => true,
		},
		resourceTypes: ["Rivet.DurableObject"],
		verifyBinding,
	});
	return { definition, mappers, verifyBinding };
}

it("maps WebSocket and key-value declarations to the same real Alchemy object", async () => {
	const { definition, mappers, verifyBinding } = setup();
	const mapped = mapBindleToAlchemy(definition, mappers, {
		assessRequirements: () => ({ status: "supported" }),
	});
	const providers = Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
			Provider.succeed(DurableObjectResource, {
				reconcile: () =>
					Effect.succeed({
						name: "websocket",
						pool: "pool",
						endpoint: "https://example.test",
						namespace: "test",
						token: undefined,
					}),
				delete: () => Effect.void,
			}),
		),
	);
	const result = await Effect.runPromise(
		Effect.provide(mapped, providers).pipe(
			Effect.provideService(StackContext, {
				name: "App",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}),
		),
	);
	expect(result.primary.websocket).toBe(result.primary.store);
	expect(result.primary.websocket).toMatchObject({
		FQN: "websocket",
		Type: "Rivet.DurableObject",
	});
	expect(result.resources).toHaveLength(1);
	expect(verifyBinding).toHaveBeenCalledWith(
		expect.objectContaining({
			kv: expect.objectContaining({
				resourceName: "store",
				namespace: "chat:store",
				allow: ["get", "set"],
			}),
		}),
	);
});

it("rejects changed key-value grants", () => {
	const { definition, mappers } = setup();
	const declaration = definition.resources.store;
	if (!declaration) throw new Error("missing store");
	expect(() =>
		mappers.kv.validate?.({
			bindleName: "chat",
			declaration: { ...declaration, declaredAllow: ["get", "delete"] },
			requirements: definition.requirements,
			entrypoint: undefined,
			dependencyDeclarations: {},
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
});

it("rejects accessor-backed key-value declarations without invoking them", () => {
	const { definition, mappers } = setup();
	const declaration = definition.resources.store;
	if (!declaration) throw new Error("missing store");
	const getter = vi.fn(() => "store");
	const altered = { ...declaration };
	Object.defineProperty(altered, "name", { enumerable: true, get: getter });
	expect(() =>
		mappers.kv.validate?.({
			bindleName: "chat",
			declaration: altered,
			requirements: definition.requirements,
			entrypoint: undefined,
			dependencyDeclarations: {},
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	expect(getter).not.toHaveBeenCalled();
});

it("rejects an accessor-backed shared dependency without invoking it", () => {
	const { definition, mappers } = setup();
	const websocket = definition.resources.websocket;
	const store = definition.resources.store;
	if (!websocket || !store) throw new Error("missing resource");
	const getter = vi.fn(() => store);
	const dependencyDeclarations = Object.defineProperty({}, "store", {
		enumerable: true,
		get: getter,
	});
	expect(() =>
		mappers.websocket.validate?.({
			bindleName: "chat",
			declaration: websocket,
			requirements: definition.requirements,
			entrypoint: definition.entrypoint("websocket"),
			dependencyDeclarations,
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	expect(getter).not.toHaveBeenCalled();
});
