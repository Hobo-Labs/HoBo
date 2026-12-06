import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHostRuntimeContext } from "alchemy/Runtime/Process";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { createBindleWebSocketWitHost } from "../../../../../runtime/core/src/websocket-wit-host.js";
import { instantiateBindleWebSocketAsync } from "../../../../../runtime/core/src/bindle-websocket-component.js";
import { bindRivetWebSocketComponent } from "../../src/rivet-websocket-component.js";

const require = createRequire(import.meta.url);
const root = dirname(require.resolve("@alchemy.run/rivet/package.json"));
const { runDurableObjects } = await import(
	pathToFileURL(join(root, "lib/internal/Runtime.js")).href
);
let next = 0;
const componentDirectory = process.env.HOBO_TEST_WEBSOCKET_COMPONENT;
if (!componentDirectory) throw new Error("WebSocket component is required");
const { instantiate } = await import(
	pathToFileURL(join(componentDirectory, "guest.js")).href
);
const instance = Effect.promise(async () => {
	const host = createBindleWebSocketWitHost(
		{
			bindleName: "chat",
			applicationName: "websocket",
			resources: {
				websocket: {
					kind: "websocket",
					name: "websocket",
					declaredAllow: ["accept", "send", "subscribe", "broadcast"],
					dependsOn: [],
				},
			},
			edges: [],
		},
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
	const started = await instantiateBindleWebSocketAsync(host.wit, {
		component: {
			digest,
			imports: ["hobo:websocket/sockets@0.1.0"],
			instantiate: factory,
		},
		verify: (candidate, selected) =>
			candidate.digest === digest &&
			candidate.instantiate === factory &&
			selected === host.wit,
	});
	if (started.status !== "started")
		throw new Error(`WebSocket component startup: ${started.status}`);
	const component = started.value;
	const handler =
		component["hobo:websocket/handler@0.1.0"] ?? component.handler;
	if (!handler) throw new Error("WebSocket component handler is missing");
	const sockets = bindRivetWebSocketComponent(host, handler, {
		inFlight: 4,
		timeoutMs: 2000,
	});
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
const runtime = {
	...createHostRuntimeContext("Rivet.DurableObject")("websocket"),
	Type: "Rivet.DurableObject",
	alwaysServe: true,
};
await Effect.runPromise(
	runDurableObjects([
		{ name: "websocket", instance, context: Context.empty(), runtime },
	]),
);
