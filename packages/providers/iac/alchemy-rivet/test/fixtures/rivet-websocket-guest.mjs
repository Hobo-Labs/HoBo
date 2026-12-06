import { broadcast, send, subscribe } from "hobo:websocket/sockets@0.1.0";

export const handler = {
	async onOpen(peer) {
		const result = await subscribe(peer, "room");
		if (result.tag !== "committed") return { tag: "rejected", val: result.val };
		await send(peer, { tag: "text", val: "ready" });
		return { tag: "handled" };
	},
	async onMessage(_peer, message) {
		const result = await broadcast("room", message);
		if (result.tag === "unknown") return { tag: "unknown" };
		return result.tag === "completed"
			? { tag: "handled" }
			: { tag: "rejected", val: result.val };
	},
	async onClose() {
		return { tag: "handled" };
	},
};
