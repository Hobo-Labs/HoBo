import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DurableObject, DurableObjectState } from "@alchemy.run/rivet";
import { bindle, sessionReplay } from "@hobo/bindles";
import * as Effect from "effect/Effect";
import { createBindleWebSocketWitHostForDefinition } from "@hobo/runtime-core/websocket-wit-host";
import {
	bindStartedWebSocketApplication,
	instantiateBindleWebSocketApplication,
} from "@hobo/runtime-core/bindle-websocket-application";
import { createBindleKvScope } from "@hobo/runtime-core/bindle-kv-host";
import { instantiateBindleAsync } from "@hobo/runtime-core/bindle-storage-component";
import { bindRivetWebSocketCallbacks } from "../../src/rivet-websocket-component.js";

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
		const composed = process.env.HOBO_TEST_WEBSOCKET_COMPOSED === "yes";
		const definition = bindle("chat", (b) => {
			const store = b.kv().allow("get", "set");
			const websocket = b
				.websocket()
				.allow("accept", "send", "subscribe", "broadcast")
				.with(sessionReplay({ enabled: false }));
			return composed
				? { websocket: websocket.dependsOn(store), store }
				: { websocket };
		});
		const host = createBindleWebSocketWitHostForDefinition(
			definition,
			"websocket",
			{
				scope: "local-activation",
				limits: {
					connections: 4,
					topicsPerConnection: 2,
					frameBytes: 100,
					inFlight: 4,
					sendTimeoutMs: 2000,
				},
			},
		);
		const factory = (imports) =>
			instantiate(
				async (name) =>
					WebAssembly.compile(await readFile(join(componentDirectory, name))),
				imports,
			);
		const digest = `sha256:${createHash("sha256")
			.update(await readFile(join(dirname(componentDirectory), "guest.wasm")))
			.digest("hex")}`;
		let started;
		if (composed) {
			const graph = {
				bindleName: definition.name,
				applicationName: "websocket",
				resources: definition.resources,
				edges: definition.edges,
			};
			const port = {
				async get(key) {
					const value = await Effect.runPromise(state.storage.get(key));
					return {
						status: "ok",
						value: value === undefined ? undefined : Uint8Array.from(value),
					};
				},
				async set(key, value) {
					await Effect.runPromise(state.storage.put(key, Array.from(value)));
					return { status: "ok", value: undefined };
				},
				async delete(key) {
					await Effect.runPromise(state.storage.delete(key));
					return { status: "ok", value: undefined };
				},
			};
			const kv = createBindleKvScope(graph, "store", port, {
				maxInFlight: 4,
				timeoutMs: 5000,
				verify: () => true,
			});
			const result = await instantiateBindleAsync(
				{ websocket: host.wit, kv: kv.wit },
				{
					component: {
						digest,
						imports: [
							"hobo:websocket/sockets@0.1.0",
							"hobo:keyvalue/store@0.1.0",
						],
						instantiate: factory,
					},
					verify: (candidate, selected) =>
						candidate.digest === digest &&
						candidate.instantiate === factory &&
						selected.websocket === host.wit &&
						selected.kv === kv.wit,
				},
			);
			started = bindStartedWebSocketApplication(host, result, {
				inFlight: 4,
				timeoutMs: 5000,
			});
		} else {
			started = await instantiateBindleWebSocketApplication(host, {
				component: {
					digest,
					imports: ["hobo:websocket/sockets@0.1.0"],
					instantiate: factory,
				},
				verify: (candidate, selected) =>
					candidate.digest === digest &&
					candidate.instantiate === factory &&
					selected === host.wit,
				callbacks: { inFlight: 4, timeoutMs: 2000 },
			});
		}
		if (started.status !== "started")
			throw new Error(`WebSocket component startup: ${started.status}`);
		const sockets = bindRivetWebSocketCallbacks(host, started.callbacks);
		return {
			fetch: Effect.gen(function* () {
				const accepted = yield* sockets.accept(`connection-${++next}`, {
					path: "/",
				});
				if (accepted.admission.result.kind === "attached") {
					if (accepted.callback?.tag !== "handled")
						throw new Error("component rejected socket");
				}
				return accepted.admission.response;
			}),
			webSocketMessage: (socket, message) =>
				Effect.gen(function* () {
					const outcome = yield* sockets.message(socket, message);
					if (outcome.tag !== "handled")
						throw new Error("component rejected message");
				}),
			webSocketClose: (socket, code, reason, clean) =>
				sockets.close(socket, { code, reason, clean }).pipe(Effect.asVoid),
			webSocketError: (socket) =>
				sockets
					.close(socket, { code: 1006, reason: "", clean: false })
					.pipe(Effect.asVoid),
		};
	});
});
globalThis.__ALCHEMY_RUNTIME__ = true;
const WebSocketObject = DurableObject()(
	"websocket",
	{ main: import.meta.url },
	Effect.succeed(instance),
);
await bootstrap([WebSocketObject]);
