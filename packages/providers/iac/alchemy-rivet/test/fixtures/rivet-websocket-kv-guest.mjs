import { broadcast, send, subscribe } from "hobo:websocket/sockets@0.1.0";
import { get, set } from "hobo:keyvalue/store@0.1.0";

export const handler = {
	async onOpen(peer) {
		const saved = await set("opened", new Uint8Array([7]));
		if (saved.tag !== "ok") return { tag: "unknown" };
		const result = await subscribe(peer, "room");
		if (result.tag !== "committed") return { tag: "rejected", val: result.val };
		await send(peer, { tag: "text", val: "ready" });
		return { tag: "handled" };
	},
	async onMessage(_peer, message) {
		const saved = await get("opened");
		if (saved.tag !== "ok" || saved.val?.[0] !== 7) return { tag: "unknown" };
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
