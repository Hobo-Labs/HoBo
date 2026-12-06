import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHostRuntimeContext } from "alchemy/Runtime/Process";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { createRivetWebSocketSessions } from "../../src/rivet-websocket-sessions.js";

const require = createRequire(import.meta.url);
const root = dirname(require.resolve("@alchemy.run/rivet/package.json"));
const { runDurableObjects } = await import(
	pathToFileURL(join(root, "lib/internal/Runtime.js")).href
);
let next = 0;
const instance = Effect.sync(() => {
	const sessions = createRivetWebSocketSessions({
		connections: 4,
		topicsPerConnection: 2,
		frameBytes: 100,
		inFlight: 4,
		sendTimeoutMs: 2000,
	});
	return {
		fetch: Effect.gen(function* () {
			const accepted = yield* sessions.accept(`connection-${++next}`);
			if (accepted.result.kind === "attached") {
				sessions.subscribe(accepted.result.connection, "room");
				yield* Effect.promise(() =>
					sessions.send(accepted.result.connection, "ready"),
				);
			}
			return accepted.response;
		}),
		webSocketMessage: (_socket, message) =>
			Effect.promise(async () => {
				await sessions.broadcast("room", message);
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
