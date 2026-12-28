import { once } from "node:events";
import { expect, it } from "vitest";
import { load } from "../cli/load.js";
import { gatewayServer } from "../platform/server.js";

it("resolves owner credentials and closes the session before listening locally", async () => {
	const events: string[] = [];
	const config = await load(
		".",
		{
			HOBO_AI_DATABASE: ":memory:",
			HOBO_AI_MODELS: "openai/gpt-4.1",
		},
		{
			async establish() {
				return { status: "established" };
			},
			credentials() {
				return {
					async resolve(ref) {
						events.push(ref);
						return { token: ref.slice(8) };
					},
				};
			},
			async close() {
				events.push("closed");
			},
		},
	);
	expect(events).toEqual([
		"owner://HOBO_AI_TOKEN",
		"owner://OPENAI_API_KEY",
		"closed",
	]);
	expect(config.port).toBe(4312);
	const server = gatewayServer(config, 0);
	try {
		await once(server, "listening");
		expect(server.address()).toMatchObject({ address: "127.0.0.1" });
	} finally {
		server.close();
	}
});
