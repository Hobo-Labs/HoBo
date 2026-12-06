import type * as Handler from "@hobo/runtime-wit/websocket-handler";
import type * as Wit from "@hobo/runtime-wit/websocket";
import { createTimedOperationBoundary } from "./timed-operation-boundary.js";
import type { createWebSocketWitHost } from "./websocket-wit-host.js";

export type WebSocketComponentHandler = Pick<
	typeof Handler,
	"onOpen" | "onMessage" | "onClose"
>;
export interface WebSocketCallbackLimits {
	readonly inFlight: number;
	readonly timeoutMs: number;
}
const encoder = new TextEncoder();
const rejectionCodes: readonly Wit.RejectionCode[] = [
	"invalid-argument",
	"forbidden",
	"unsupported",
	"closed",
	"capacity-exceeded",
	"unavailable",
];
function bounded(value: string, max: number): boolean {
	return value.length <= max && encoder.encode(value).byteLength <= max;
}
function knownOutcome(
	outcome: Handler.CallbackOutcome,
): Handler.CallbackOutcome {
	if (outcome?.tag === "handled" || outcome?.tag === "unknown") return outcome;
	if (outcome?.tag === "rejected" && rejectionCodes.includes(outcome.val))
		return outcome;
	return { tag: "unknown" };
}

/* oxlint-disable anti-slop/no-runtime-typeof */
function validHandler(handler: WebSocketComponentHandler): boolean {
	return (
		handler !== null &&
		typeof handler === "object" &&
		typeof handler.onOpen === "function" &&
		typeof handler.onMessage === "function" &&
		typeof handler.onClose === "function"
	);
}
/* oxlint-enable anti-slop/no-runtime-typeof */

export function createWebSocketComponentCallbacks(
	host: ReturnType<typeof createWebSocketWitHost>,
	handler: WebSocketComponentHandler,
	limits: WebSocketCallbackLimits,
) {
	if (!validHandler(handler))
		throw new TypeError("Invalid WebSocket component handler");
	if (
		!Number.isSafeInteger(limits.inFlight) ||
		limits.inFlight < 1 ||
		limits.inFlight > 10_000 ||
		!Number.isSafeInteger(limits.timeoutMs) ||
		limits.timeoutMs < 1 ||
		limits.timeoutMs > 300_000
	)
		throw new TypeError("Invalid WebSocket callback limits");
	const boundary = createTimedOperationBoundary(
		limits.inFlight,
		limits.timeoutMs,
	);
	const { onOpen, onMessage, onClose } = handler;
	const reference = (peer: Wit.Connection): Wit.Connection =>
		Object.freeze({
			scope: peer.scope,
			id: peer.id,
			generation: peer.generation,
		});
	async function dispatch(
		peer: Wit.Connection,
		operation: "accept" | "receive",
		invoke: () => Promise<Handler.CallbackOutcome>,
	): Promise<Handler.CallbackOutcome> {
		if (!host.isAvailable()) return { tag: "rejected", val: "unavailable" };
		if (
			!host.hasGrant("accept") &&
			(operation === "accept" || !host.hasGrant("connect"))
		)
			return { tag: "rejected", val: "forbidden" };
		if (!host.isCurrent(peer)) return { tag: "rejected", val: "closed" };
		const outcome = await boundary.run<Handler.CallbackOutcome>(
			{ tag: "rejected", val: "capacity-exceeded" },
			{ tag: "unknown" },
			async () => {
				if (!host.isCurrent(peer)) return { tag: "rejected", val: "closed" };
				return knownOutcome(await invoke());
			},
		);
		if (outcome.tag === "unknown") host.retire();
		return host.isAvailable() ? outcome : { tag: "unknown" };
	}
	return Object.freeze({
		onOpen(peer: Wit.Connection, metadata: Handler.OpenMetadata) {
			if (
				!bounded(metadata.path, 4096) ||
				(metadata.protocol !== undefined && !bounded(metadata.protocol, 128))
			)
				return Promise.resolve<Handler.CallbackOutcome>({
					tag: "rejected",
					val: "invalid-argument",
				});
			const selected = reference(peer);
			const captured = { ...metadata };
			return dispatch(selected, "accept", () => onOpen(selected, captured));
		},
		onMessage(peer: Wit.Connection, message: Wit.Frame) {
			if (
				(message.tag === "text" &&
					!bounded(message.val, host.limits.frameBytes)) ||
				(message.tag === "binary" &&
					message.val.byteLength > host.limits.frameBytes)
			)
				return Promise.resolve<Handler.CallbackOutcome>({
					tag: "rejected",
					val: "invalid-argument",
				});
			const snapshot: Wit.Frame =
				message.tag === "text"
					? { tag: "text", val: message.val }
					: { tag: "binary", val: message.val.slice() };
			const selected = reference(peer);
			return dispatch(selected, "receive", () => onMessage(selected, snapshot));
		},
		onClose(peer: Wit.Connection, metadata: Handler.CloseMetadata) {
			if (
				!Number.isInteger(metadata.code) ||
				metadata.code < 0 ||
				metadata.code > 65535 ||
				!bounded(metadata.reason, 123)
			)
				return Promise.resolve<Handler.CallbackOutcome>({
					tag: "rejected",
					val: "invalid-argument",
				});
			const selected = reference(peer);
			const captured = { ...metadata };
			return dispatch(selected, "receive", () => onClose(selected, captured));
		},
	});
}
