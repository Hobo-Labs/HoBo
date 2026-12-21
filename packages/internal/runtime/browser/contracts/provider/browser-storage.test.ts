import { expect, it } from "vitest";
import { createBrowserEventStore } from "../../src/index.js";
import pact from "../browser-storage.pact.json" with { type: "json" };

it.each(pact.interactions)("$description", async ({ request, response }) => {
	const store = await createBrowserEventStore({
		partitionId: "browser-storage-provider",
		allowTransient: true,
	});
	try {
		if (request.method === "persistenceStatus" && response.mode) {
			expect(response.mode.split(" | ")).toContain(store.persistenceMode);
			expect(store.persistenceMode).toBe("transient-memory");
			return;
		}
		const { streamId, events, options } = request;
		if (
			request.method !== "append" ||
			response.readAllCount === undefined ||
			!streamId ||
			!events ||
			options?.actor.kind !== "system"
		)
			throw new Error(`Unexpected browser storage request: ${request.method}`);
		const result = await store.append(streamId, events, {
			...options,
			actor: { kind: options.actor.kind, id: options.actor.id },
		});
		expect(result.appended.length === events.length).toBe(response.ok);
		const replay = [];
		for await (const { event } of store.readAll()) replay.push(event);
		expect(replay).toHaveLength(response.readAllCount);
		expect(replay).toMatchObject(events);
	} finally {
		store.close();
	}
});
