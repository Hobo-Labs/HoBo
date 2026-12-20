import { infisicalWorld } from "./support/pact-world.js";

export const world = infisicalWorld;
export const fault = {
	fetchImpl: async () => new Response("", { status: 503 }),
};
