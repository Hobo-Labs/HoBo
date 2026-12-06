import type * as Wit from "@hobo/runtime-wit/websocket";
import {
	createWebSocketSessions,
	type WebSocketAttachOutcome,
	type WebSocketConnection,
	type WebSocketFrame,
	type WebSocketReservation,
	type WebSocketSendOutcome,
	type WebSocketSessionLimits,
	type WebSocketTransport,
} from "./websocket-sessions.js";

export type WebSocketWitOperation =
	| "connect"
	| "send"
	| "subscribe"
	| "broadcast"
	| "close";
export interface WebSocketWitHostOptions {
	readonly scope: string;
	readonly limits: WebSocketSessionLimits;
	readonly allow: readonly WebSocketWitOperation[];
}
export interface WebSocketWitHost {
	limits: typeof Wit.limits;
	connect: typeof Wit.connect;
	send: typeof Wit.send;
	subscribe: typeof Wit.subscribe;
	unsubscribe: typeof Wit.unsubscribe;
	broadcast: typeof Wit.broadcast;
	close: typeof Wit.close;
}

const maxGeneration = (1n << 64n) - 1n;
const encoder = new TextEncoder();
function sendOutcome(outcome: WebSocketSendOutcome): Wit.SendOutcome {
	if (outcome === "accepted" || outcome === "unknown") return { tag: outcome };
	return {
		tag: "rejected",
		val: outcome === "invalid-frame" ? "invalid-argument" : outcome,
	};
}

export function createWebSocketWitHost(options: WebSocketWitHostOptions) {
	const { scope } = options;
	if (
		scope.length === 0 ||
		scope.length > 128 ||
		encoder.encode(scope).byteLength > 128
	)
		throw new TypeError("Invalid WebSocket activation scope");
	const limits = Object.freeze({ ...options.limits });
	const sessions = createWebSocketSessions(limits);
	const allowed = new Set(options.allow);
	if (
		options.allow.length > 5 ||
		allowed.size !== options.allow.length ||
		[...allowed].some(
			(operation) =>
				!["connect", "send", "subscribe", "broadcast", "close"].includes(
					operation,
				),
		)
	)
		throw new TypeError("Invalid WebSocket operation grants");
	const pending = new WeakMap<WebSocketReservation, bigint>();
	const references = new WeakMap<WebSocketConnection, Wit.Connection>();
	const active = new Map<
		string,
		{ connection: WebSocketConnection; reference: Wit.Connection }
	>();
	let generation = 0n;
	function reserve(id: string) {
		if (generation === maxGeneration)
			return { kind: "capacity-exceeded" } as const;
		const result = sessions.reserve(id);
		if (result.kind === "reserved")
			pending.set(result.reservation, ++generation);
		return result;
	}
	function release(reservation: WebSocketReservation): boolean {
		const released = sessions.release(reservation);
		if (released) pending.delete(reservation);
		return released;
	}
	function activate(
		reservation: WebSocketReservation,
		transport: WebSocketTransport,
	) {
		const number = pending.get(reservation);
		if (number === undefined) return { kind: "invalid-reservation" } as const;
		const result = sessions.activate(reservation, transport);
		if (result.kind === "attached") {
			pending.delete(reservation);
			const reference = Object.freeze({
				scope,
				id: result.connection.id,
				generation: number,
			});
			references.set(result.connection, reference);
			active.set(reference.id, { connection: result.connection, reference });
		}
		return result;
	}
	function attach(
		id: string,
		transport: WebSocketTransport,
	): WebSocketAttachOutcome {
		const result = reserve(id);
		if (result.kind !== "reserved") return result;
		const attached = activate(result.reservation, transport);
		if (attached.kind !== "attached")
			throw new Error("WebSocket reservation disappeared");
		return attached;
	}
	function detach(connection: WebSocketConnection): boolean {
		if (!sessions.detach(connection)) return false;
		const entry = active.get(connection.id);
		if (entry?.connection === connection) active.delete(connection.id);
		return true;
	}
	function resolve(peer: Wit.Connection): WebSocketConnection | undefined {
		if (peer.scope !== scope) return undefined;
		const entry = active.get(peer.id);
		return entry?.reference.generation === peer.generation
			? entry.connection
			: undefined;
	}
	function frame(message: Wit.Frame): WebSocketFrame | undefined {
		if (message.tag === "binary")
			return message.val.byteLength <= limits.frameBytes
				? message.val
				: undefined;
		if (
			message.tag === "text" &&
			message.val.length <= limits.frameBytes &&
			encoder.encode(message.val).byteLength <= limits.frameBytes
		)
			return message.val;
		return undefined;
	}
	const wit: WebSocketWitHost = {
		limits: async () => ({
			tag: "available",
			val: { ...limits, sendTimeoutMs: BigInt(limits.sendTimeoutMs) },
		}),
		connect: async () => ({
			tag: "rejected",
			val: allowed.has("connect") ? "unsupported" : "forbidden",
		}),
		close: async () => ({
			tag: "rejected",
			val: allowed.has("close") ? "unsupported" : "forbidden",
		}),
		send: async (peer, message) => {
			if (!allowed.has("send")) return { tag: "rejected", val: "forbidden" };
			const connection = resolve(peer);
			if (!connection) return { tag: "rejected", val: "closed" };
			const value = frame(message);
			if (value === undefined)
				return { tag: "rejected", val: "invalid-argument" };
			return sendOutcome(await sessions.send(connection, value));
		},
		subscribe: async (peer, topic) => membership(peer, topic, true),
		unsubscribe: async (peer, topic) => membership(peer, topic, false),
		broadcast: async (topic, message) => {
			if (!allowed.has("broadcast"))
				return { tag: "rejected", val: "forbidden" };
			const value = frame(message);
			if (value === undefined)
				return { tag: "rejected", val: "invalid-argument" };
			const result = await sessions.broadcast(topic, value);
			if (result.kind === "invalid-topic")
				return { tag: "rejected", val: "invalid-argument" };
			const outcomes: Wit.RecipientOutcome[] = [];
			for (const item of result.outcomes) {
				const reference = references.get(item.connection);
				if (!reference) return { tag: "rejected", val: "unavailable" };
				outcomes.push({
					connection: reference,
					outcome: sendOutcome(item.outcome),
				});
			}
			return { tag: "completed", val: outcomes };
		},
	};
	function membership(
		peer: Wit.Connection,
		topic: string,
		subscribe: boolean,
	): Wit.MembershipOutcome {
		if (!allowed.has("subscribe")) return { tag: "rejected", val: "forbidden" };
		const connection = resolve(peer);
		if (!connection) return { tag: "rejected", val: "closed" };
		const result = subscribe
			? sessions.subscribe(connection, topic)
			: sessions.unsubscribe(connection, topic);
		if (result === "subscribed" || result === "unsubscribed")
			return { tag: "committed" };
		return {
			tag: "rejected",
			val: result === "invalid-topic" ? "invalid-argument" : result,
		};
	}
	return Object.freeze({
		reserve,
		release,
		activate,
		attach,
		detach,
		subscribe: sessions.subscribe,
		unsubscribe: sessions.unsubscribe,
		send: sessions.send,
		broadcast: sessions.broadcast,
		connectionRef: (connection: WebSocketConnection) =>
			references.get(connection),
		wit: Object.freeze(wit),
	});
}
