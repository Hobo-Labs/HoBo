import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHostRuntimeContext } from "alchemy/Runtime/Process";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { createWebSocketWitHost } from "../../../../../runtime/core/src/websocket-wit-host.js";
import { bindRivetWebSocketSessions } from "../../src/rivet-websocket-sessions.js";

const require = createRequire(import.meta.url);
const root = dirname(require.resolve("@alchemy.run/rivet/package.json"));
const { runDurableObjects } = await import(
	pathToFileURL(join(root, "lib/internal/Runtime.js")).href
);
let next = 0;
const instance = Effect.sync(() => {
	const host = createWebSocketWitHost({
		scope: "local-activation",
		limits: {
			connections: 4,
			topicsPerConnection: 2,
			frameBytes: 100,
			inFlight: 4,
			sendTimeoutMs: 2000,
		},
		allow: ["send", "subscribe", "broadcast"],
	});
	const sessions = bindRivetWebSocketSessions(host);
	return {
		fetch: Effect.gen(function* () {
			const accepted = yield* sessions.accept(`connection-${++next}`);
			if (accepted.result.kind === "attached") {
				const peer = host.connectionRef(accepted.result.connection);
				if (!peer) throw new Error("missing connection reference");
				yield* Effect.promise(() => host.wit.subscribe(peer, "room"));
				yield* Effect.promise(() =>
					host.wit.send(peer, { tag: "text", val: "ready" }),
				);
			}
			return accepted.response;
		}),
		webSocketMessage: (_socket, message) =>
			Effect.promise(async () => {
				const frame =
					message instanceof Uint8Array
						? { tag: "binary", val: message }
						: { tag: "text", val: message };
				await host.wit.broadcast("room", frame);
			}),
		webSocketClose: (socket) =>
			Effect.sync(() => {
				sessions.closed(socket);
			}),
		webSocketError: (socket) =>
			Effect.sync(() => {
				sessions.closed(socket);
			}),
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
