import type { UpgradeOptions, WebSocket } from "@alchemy.run/rivet";
import {
	createWebSocketComponentCallbacks,
	ownsWebSocketComponentCallbacks,
	type WebSocketCallbackLimits,
	type WebSocketComponentHandler,
} from "@hobo/runtime-core/websocket-component-callbacks";
import type { createWebSocketWitHost } from "@hobo/runtime-core/websocket-wit-host";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { bindRivetWebSocketSessions } from "./rivet-websocket-sessions.js";

type Host = ReturnType<typeof createWebSocketWitHost>;
type OpenMetadata = Parameters<WebSocketComponentHandler["onOpen"]>[1];
type CloseMetadata = Parameters<WebSocketComponentHandler["onClose"]>[1];

type AdmissionEffect = ReturnType<
	ReturnType<typeof bindRivetWebSocketSessions>["accept"]
>;
type CallbackOutcome = Awaited<ReturnType<WebSocketComponentHandler["onOpen"]>>;

export interface RivetWebSocketComponentBindings {
	readonly accept: (
		id: string,
		metadata: OpenMetadata,
		options?: UpgradeOptions,
	) => Effect.Effect<
		{
			readonly admission:
				| Effect.Success<AdmissionEffect>
				| {
						readonly response: HttpServerResponse.HttpServerResponse;
						readonly result: { readonly kind: "forbidden" };
				  };
			readonly callback?: CallbackOutcome;
		},
		Effect.Error<AdmissionEffect>,
		Effect.Services<AdmissionEffect>
	>;
	readonly message: (
		socket: WebSocket,
		value: string | Uint8Array,
	) => Effect.Effect<CallbackOutcome>;
	readonly close: (
		socket: WebSocket,
		metadata: CloseMetadata,
	) => Effect.Effect<CallbackOutcome>;
}

export function bindRivetWebSocketComponent(
	host: Host,
	handler: WebSocketComponentHandler,
	limits: WebSocketCallbackLimits,
): RivetWebSocketComponentBindings {
	const callbacks = createWebSocketComponentCallbacks(host, handler, limits);
	return bindRivetWebSocketCallbacks(host, callbacks);
}

export function bindRivetWebSocketCallbacks(
	host: Host,
	callbacks: ReturnType<typeof createWebSocketComponentCallbacks>,
): RivetWebSocketComponentBindings {
	if (!ownsWebSocketComponentCallbacks(host, callbacks))
		throw new TypeError("WebSocket callbacks belong to a different host");
	const sessions = bindRivetWebSocketSessions(host);
	const closing = new WeakSet<WebSocket>();
	const peerFor = (socket: WebSocket) => {
		const connection = sessions.connectionFor(socket);
		return connection && host.connectionRef(connection);
	};
	const accept = Effect.fnUntraced(function* (
		id: string,
		metadata: OpenMetadata,
		options?: UpgradeOptions,
	) {
		if (!host.hasGrant("accept"))
			return {
				admission: {
					response: HttpServerResponse.empty({ status: 403 }),
					result: { kind: "forbidden" } as const,
				},
			};
		const admission = yield* sessions.accept(id, options);
		if (admission.result.kind !== "attached") return { admission };
		const peer = host.connectionRef(admission.result.connection);
		if (!peer) {
			host.retire();
			return { admission, callback: { tag: "unknown" } as const };
		}
		const callback = yield* Effect.promise(() =>
			callbacks.onOpen(peer, metadata),
		);
		return { admission, callback };
	});
	const message = (socket: WebSocket, value: string | Uint8Array) =>
		Effect.promise(async () => {
			const peer = peerFor(socket);
			if (!peer || closing.has(socket))
				return { tag: "rejected", val: "closed" } as const;
			const frame =
				value instanceof Uint8Array
					? ({ tag: "binary", val: value } as const)
					: ({ tag: "text", val: value } as const);
			return callbacks.onMessage(peer, frame);
		});
	const close = (socket: WebSocket, metadata: CloseMetadata) =>
		Effect.promise(async () => {
			const peer = peerFor(socket);
			if (!peer || closing.has(socket))
				return { tag: "rejected", val: "closed" } as const;
			closing.add(socket);
			try {
				return await callbacks.onClose(peer, metadata);
			} finally {
				sessions.closed(socket);
			}
		});
	return Object.freeze({ accept, message, close });
}
