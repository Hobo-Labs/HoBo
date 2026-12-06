import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHostRuntimeContext } from "alchemy/Runtime/Process";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { createWebSocketWitHost } from "../../../../../runtime/core/src/websocket-wit-host.js";
import { createWebSocketComponentCallbacks } from "../../../../../runtime/core/src/websocket-component-callbacks.js";
import { instantiateBindleWebSocketAsync } from "../../../../../runtime/core/src/bindle-websocket-component.js";
import { bindRivetWebSocketSessions } from "../../src/rivet-websocket-sessions.js";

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
	const host = createWebSocketWitHost({
		scope: "local-activation",
		limits: {
			connections: 4,
			topicsPerConnection: 2,
			frameBytes: 100,
			inFlight: 4,
			sendTimeoutMs: 2000,
		},
		allow: ["accept", "send", "subscribe", "broadcast"],
	});
	const sessions = bindRivetWebSocketSessions(host);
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
	const callbacks = createWebSocketComponentCallbacks(host, handler, {
		inFlight: 4,
		timeoutMs: 2000,
	});
	const closing = new WeakSet();
	const closeSession = async (socket, metadata) => {
		if (closing.has(socket)) return;
		closing.add(socket);
		const connection = sessions.connectionFor(socket);
		const peer = connection && host.connectionRef(connection);
		try {
			if (peer) await callbacks.onClose(peer, metadata);
		} finally {
			sessions.closed(socket);
		}
	};
	return {
		fetch: Effect.gen(function* () {
			const accepted = yield* sessions.accept(`connection-${++next}`);
			if (accepted.result.kind === "attached") {
				const peer = host.connectionRef(accepted.result.connection);
				if (!peer) throw new Error("missing connection reference");
				const outcome = yield* Effect.promise(() =>
					callbacks.onOpen(peer, { path: "/" }),
				);
				if (outcome.tag !== "handled")
					throw new Error("component rejected socket");
			}
			return accepted.response;
		}),
		webSocketMessage: (socket, message) =>
			Effect.promise(async () => {
				const connection = sessions.connectionFor(socket);
				const peer = connection && host.connectionRef(connection);
				if (!peer) throw new Error("socket connection is unavailable");
				const frame =
					message instanceof Uint8Array
						? { tag: "binary", val: message }
						: { tag: "text", val: message };
				const outcome = await callbacks.onMessage(peer, frame);
				if (outcome.tag !== "handled")
					throw new Error("component rejected message");
			}),
		webSocketClose: (socket, code, reason, clean) =>
			Effect.promise(() => closeSession(socket, { code, reason, clean })),
		webSocketError: (socket) =>
			Effect.promise(() =>
				closeSession(socket, { code: 1006, reason: "", clean: false }),
			),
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
