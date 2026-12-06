import {
	upgrade,
	type UpgradeOptions,
	type WebSocket as RivetWebSocket,
} from "@alchemy.run/rivet";
import {
	createWebSocketSessions,
	type WebSocketConnection,
	type WebSocketSessionLimits,
} from "@hobo/runtime-core/websocket-sessions";
import * as Effect from "effect/Effect";

export function createRivetWebSocketSessions(limits: WebSocketSessionLimits) {
	const sessions = createWebSocketSessions(limits);
	const sockets = new WeakMap<RivetWebSocket, WebSocketConnection>();
	function bind(id: string, socket: RivetWebSocket) {
		if (sockets.has(socket)) return { kind: "duplicate-socket" } as const;
		const result = sessions.attach(id, {
			send: (frame) => Effect.runPromise(socket.send(frame)),
		});
		if (result.kind === "attached") sockets.set(socket, result.connection);
		return result;
	}
	function connectionFor(
		socket: RivetWebSocket,
	): WebSocketConnection | undefined {
		return sockets.get(socket);
	}
	function closed(socket: RivetWebSocket): boolean {
		const connection = sockets.get(socket);
		if (!connection) return false;
		sockets.delete(socket);
		return sessions.detach(connection);
	}
	function accept(id: string, options?: UpgradeOptions) {
		return Effect.gen(function* () {
			const [response, socket] = yield* upgrade(options);
			const result = bind(id, socket);
			if (result.kind !== "attached")
				yield* socket.close(1013, "Session unavailable");
			return { response, socket, result };
		});
	}
	return Object.freeze({
		accept,
		bind,
		closed,
		connectionFor,
		subscribe: sessions.subscribe,
		unsubscribe: sessions.unsubscribe,
		send: sessions.send,
		broadcast: sessions.broadcast,
	});
}
