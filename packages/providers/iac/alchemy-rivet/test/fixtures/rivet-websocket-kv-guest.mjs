import { get, set } from "hobo:keyvalue/store@0.1.0";
import {
	broadcast,
	close,
	send,
	subscribe,
} from "hobo:websocket/sockets@0.1.0";

let latest;
export const handler = {
	async onOpen(peer) {
		latest = peer;
		const saved = await set("opened", new Uint8Array([7]));
		if (saved.tag !== "ok") return { tag: "unknown" };
		const result = await subscribe(peer, "room");
		if (result.tag !== "committed") return { tag: "rejected", val: result.val };
		await send(peer, { tag: "text", val: "ready" });
		return { tag: "handled" };
	},
	async onMessage(peer, message) {
		const saved = await get("opened");
		if (saved.tag !== "ok" || saved.val?.[0] !== 7) return { tag: "unknown" };
		if (message.tag === "text" && message.val === "close-other") {
			const outcome = await close(latest ?? peer, 1000, "done");
			return outcome.tag === "rejected"
				? { tag: "rejected", val: outcome.val }
				: { tag: "handled" };
		}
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
