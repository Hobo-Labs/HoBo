import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DurableObject, DurableObjectState } from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { bindle, sessionReplay } from "@hobo/bindles";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createRivetWebSocketDurableHandlers } from "../../src/rivet-websocket-durable-handlers.js";
import { createRivetWebSocketDurableObject } from "../../src/rivet-websocket-durable-object.js";
import { startRivetWebSocketKvActivation } from "../../src/rivet-websocket-kv-activation.js";

const require = createRequire(import.meta.url);
const root = dirname(require.resolve("@alchemy.run/rivet/package.json"));
const { bootstrap } = await import(
	pathToFileURL(join(root, "lib/internal/Bootstrap.js")).href
);
let next = 0;
const componentDirectory = process.env.HOBO_TEST_WEBSOCKET_COMPONENT;
if (!componentDirectory) throw new Error("WebSocket component is required");
const { instantiate } = await import(
	pathToFileURL(join(componentDirectory, "guest.js")).href
);
const instance = Effect.gen(function* () {
	const state = yield* DurableObjectState;
	return yield* Effect.promise(async () => {
		const definition = bindle("chat", (b) => {
			const store = b.kv().allow("get", "set");
			const websocket = b
				.websocket()
				.allow("accept", "send", "subscribe", "broadcast")
				.with(sessionReplay({ enabled: false }));
			return { websocket: websocket.dependsOn(store), store };
		});
		const factory = (imports) =>
			instantiate(
				async (name) =>
					WebAssembly.compile(await readFile(join(componentDirectory, name))),
				imports,
			);
		const digest = `sha256:${createHash("sha256")
			.update(await readFile(join(dirname(componentDirectory), "guest.wasm")))
			.digest("hex")}`;
		const started = await startRivetWebSocketKvActivation({
			graph: {
				bindleName: definition.name,
				applicationName: "websocket",
				resources: definition.resources,
				edges: definition.edges,
			},
			resourceName: "store",
			storage: state.storage,
			storageOptions: {
				namespace: "chat:store",
				maxInFlight: 4,
				timeoutMs: 5000,
			},
			scopeLimits: {
				maxInFlight: 4,
				timeoutMs: 5000,
				verify: () => true,
			},
			socketLimits: {
				connections: 4,
				topicsPerConnection: 2,
				frameBytes: 100,
				inFlight: 4,
				sendTimeoutMs: 2000,
			},
			callbackLimits: { inFlight: 4, timeoutMs: 5000 },
			component: {
				digest,
				imports: ["hobo:websocket/sockets@0.1.0", "hobo:keyvalue/store@0.1.0"],
				instantiate: factory,
			},
			verify: (candidate) =>
				candidate.digest === digest && candidate.instantiate === factory,
		});
		if (started.status !== "started")
			throw new Error(`WebSocket component startup: ${started.status}`);
		return createRivetWebSocketDurableHandlers(
			started.host,
			started.callbacks,
			{
				nextConnection: () => ({
					id: `connection-${++next}`,
					metadata: { path: "/" },
				}),
				observe: ({ event, outcome }) => {
					if (event !== "admission" && outcome.tag !== "handled")
						throw new Error(`component ${event}: ${outcome.tag}`);
				},
			},
		);
	});
});
globalThis.__ALCHEMY_RUNTIME__ = true;
const definition = bindle("chat", (b) => ({
	websocket: b
		.websocket()
		.allow("accept", "send", "subscribe", "broadcast")
		.with(sessionReplay({ enabled: false })),
}));
const factory = (imports) =>
	instantiate(
		async (name) =>
			WebAssembly.compile(await readFile(join(componentDirectory, name))),
		imports,
	);
const digest = `sha256:${createHash("sha256")
	.update(await readFile(join(dirname(componentDirectory), "guest.wasm")))
	.digest("hex")}`;
const WebSocketObject =
	process.env.HOBO_TEST_WEBSOCKET_COMPOSED === "yes"
		? DurableObject()(
				"websocket",
				{ main: import.meta.url },
				Effect.succeed(instance),
			)
		: createRivetWebSocketDurableObject({
				id: "websocket",
				main: import.meta.url,
				pool: Layer.effect(
					PoolHost,
					Effect.sync(() => {
						process.stdout.write("native-websocket-pool-built\n");
						return {
							deployExternal: () => Effect.void,
							deployCrate: () => Effect.void,
						};
					}),
				),
				definition,
				applicationName: "websocket",
				limits: {
					connections: 4,
					topicsPerConnection: 2,
					frameBytes: 100,
					inFlight: 4,
					sendTimeoutMs: 2000,
				},
				callbackLimits: { inFlight: 4, timeoutMs: 2000 },
				component: {
					digest,
					imports: ["hobo:websocket/sockets@0.1.0"],
					instantiate: factory,
				},
				verify: (candidate) =>
					candidate.digest === digest && candidate.instantiate === factory,
				nextConnection: () => ({
					id: `connection-${++next}`,
					metadata: { path: "/" },
				}),
				observe: ({ event, outcome }) => {
					if (event !== "admission" && outcome.tag !== "handled")
						throw new Error(`component ${event}: ${outcome.tag}`);
				},
			});
await bootstrap([WebSocketObject]);
