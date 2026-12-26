import { activateActor, defineActor } from "../src/actor.js";
import type { ActorHost } from "../src/ports.js";

export function activatesOnlyThroughPlacement(host: ActorHost): void {
	const Cart = defineActor({
		name: "Cart",
		initialState: () => 0,
		fold: (state: number) => state,
		handlers: {},
	});
	// @ts-expect-error
	activateActor(host, Cart, "1", { holderId: "worker" });
}
