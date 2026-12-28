import { providers } from "@hobo/ai/catalog";
import { expect, it, vi } from "vitest";
import { digest, relay } from "../worker.js";

it("applies the AI app's budget and destination policy at the site relay", async () => {
	const [anthropic] = providers;
	const worker = relay("gateway", "id", await digest("test-secret"));
	const api = vi.fn(async () =>
		Response.json({
			model: anthropic.initial,
			content: [{ type: "text", text: "Pear" }],
			usage: { input_tokens: 15, output_tokens: 3 },
		}),
	);
	vi.stubGlobal("fetch", api);
	try {
		const send = (changes: Record<string, number | string>) =>
			worker.fetch(
				new Request("https://relay.example/run", {
					method: "POST",
					headers: { Authorization: "Bearer test-secret" },
					body: JSON.stringify({
						prompt: "Name a fruit.",
						preference: "quality",
						cents: 0.2,
						keys: { anthropic: "example-key" },
						policy: { routes: [{ tag: anthropic.tag, id: anthropic.initial }] },
						...changes,
					}),
				}),
			);
		expect((await send({ cents: 0.001 })).status).toBe(400);
		expect((await send({ endpoints: "https://example.org" })).status).toBe(400);
		expect(api).not.toHaveBeenCalled();
		expect(await (await send({})).json()).toMatchObject({
			provider: "Anthropic",
			answer: "Pear",
		});
		expect(api).toHaveBeenCalledWith(
			anthropic.endpoint,
			expect.objectContaining({ method: "POST" }),
		);
	} finally {
		vi.unstubAllGlobals();
	}
});
