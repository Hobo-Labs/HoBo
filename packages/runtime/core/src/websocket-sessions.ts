import { isJsonString } from "./json.js";
import { createTimedOperationBoundary } from "./timed-operation-boundary.js";

export type WebSocketFrame = string | Uint8Array;
export interface WebSocketTransport {
	send(frame: WebSocketFrame): Promise<void>;
}
export interface WebSocketConnection {
	readonly id: string;
}
export interface WebSocketSessionLimits {
	readonly connections: number;
	readonly topicsPerConnection: number;
	readonly frameBytes: number;
	readonly inFlight: number;
	readonly sendTimeoutMs: number;
}
export type WebSocketSendOutcome =
	| "accepted"
	| "closed"
	| "invalid-frame"
	| "capacity-exceeded"
	| "unknown";
export type WebSocketAttachOutcome =
	| { readonly kind: "attached"; readonly connection: WebSocketConnection }
	| { readonly kind: "invalid-id" | "duplicate-id" | "capacity-exceeded" };
export type WebSocketSubscribeOutcome =
	| "subscribed"
	| "closed"
	| "invalid-topic"
	| "capacity-exceeded";

interface Session {
	readonly connection: WebSocketConnection;
	readonly transport: WebSocketTransport;
	readonly topics: Set<string>;
}

const encoder = new TextEncoder();
function validName(value: string): boolean {
	return (
		value.length > 0 &&
		value.length <= 128 &&
		encoder.encode(value).byteLength <= 128
	);
}
function positiveInteger(value: number, maximum: number): boolean {
	return Number.isSafeInteger(value) && value > 0 && value <= maximum;
}

export function createWebSocketSessions(limits: WebSocketSessionLimits) {
	const {
		connections,
		topicsPerConnection,
		frameBytes,
		inFlight,
		sendTimeoutMs,
	} = limits;
	if (
		!positiveInteger(connections, 10_000) ||
		!positiveInteger(topicsPerConnection, 256) ||
		!positiveInteger(frameBytes, 1_048_576) ||
		!positiveInteger(inFlight, 10_000) ||
		!positiveInteger(sendTimeoutMs, 300_000)
	)
		throw new TypeError("Invalid WebSocket session limits");
	const sessions = new Map<string, Session>();
	const sendBoundary = createTimedOperationBoundary(inFlight, sendTimeoutMs);
	function current(connection: WebSocketConnection): Session | undefined {
		const session = sessions.get(connection.id);
		return session?.connection === connection ? session : undefined;
	}
	function attach(
		id: string,
		transport: WebSocketTransport,
	): WebSocketAttachOutcome {
		if (!validName(id)) return { kind: "invalid-id" };
		if (sessions.has(id)) return { kind: "duplicate-id" };
		if (sessions.size >= connections) return { kind: "capacity-exceeded" };
		const connection = Object.freeze({ id });
		sessions.set(id, { connection, transport, topics: new Set() });
		return { kind: "attached", connection };
	}
	function detach(connection: WebSocketConnection): boolean {
		if (!current(connection)) return false;
		return sessions.delete(connection.id);
	}
	function subscribe(
		connection: WebSocketConnection,
		topic: string,
	): WebSocketSubscribeOutcome {
		const session = current(connection);
		if (!session) return "closed";
		if (!validName(topic)) return "invalid-topic";
		if (session.topics.has(topic)) return "subscribed";
		if (session.topics.size >= topicsPerConnection) return "capacity-exceeded";
		session.topics.add(topic);
		return "subscribed";
	}
	function unsubscribe(
		connection: WebSocketConnection,
		topic: string,
	): "unsubscribed" | "closed" | "invalid-topic" {
		const session = current(connection);
		if (!session) return "closed";
		if (!validName(topic)) return "invalid-topic";
		session.topics.delete(topic);
		return "unsubscribed";
	}
	function send(
		connection: WebSocketConnection,
		frame: WebSocketFrame,
	): Promise<WebSocketSendOutcome> {
		const session = current(connection);
		if (!session) return Promise.resolve("closed");
		if (isJsonString(frame) && frame.length > frameBytes)
			return Promise.resolve("invalid-frame");
		const bytes = isJsonString(frame)
			? encoder.encode(frame).byteLength
			: frame.byteLength;
		if (bytes > frameBytes) return Promise.resolve("invalid-frame");
		const snapshot = isJsonString(frame) ? frame : frame.slice();
		return sendBoundary.run<WebSocketSendOutcome>(
			"capacity-exceeded",
			"unknown",
			async () => {
				if (!current(connection)) return "closed";
				await session.transport.send(snapshot);
				return "accepted";
			},
		);
	}
	async function broadcast(
		topic: string,
		frame: WebSocketFrame,
	): Promise<
		| { readonly kind: "invalid-topic" }
		| {
				readonly kind: "completed";
				readonly outcomes: readonly {
					readonly connection: WebSocketConnection;
					readonly outcome: WebSocketSendOutcome;
				}[];
		  }
	> {
		if (!validName(topic)) return { kind: "invalid-topic" };
		const recipients = [...sessions.values()].filter((session) =>
			session.topics.has(topic),
		);
		const outcomes = await Promise.all(
			recipients.map(async (session) => ({
				connection: session.connection,
				outcome: await send(session.connection, frame),
			})),
		);
		return { kind: "completed", outcomes };
	}
	return Object.freeze({
		attach,
		detach,
		subscribe,
		unsubscribe,
		send,
		broadcast,
	});
}
