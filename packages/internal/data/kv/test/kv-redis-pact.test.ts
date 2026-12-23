import { describe, it } from "vitest";

import { createReferenceRedisStore } from "../src/index.js";
import { createRespExecutor } from "../src/resp-executor.js";
import {
	kvPactInteractions,
	verifyKvPactInteraction,
} from "./fixtures/kv-redis-pact.js";
import { freePort } from "./fixtures/port.js";

const MAX_VALUE_BYTES = 64;

describe("KvRedisExecutor pact", () => {
	it.each(
		kvPactInteractions.filter(
			({ providerState }) => providerState !== "the store cannot be reached",
		),
	)("reference store: $description", async (interaction) => {
		await verifyKvPactInteraction(
			interaction,
			createReferenceRedisStore({ maxValueBytes: MAX_VALUE_BYTES }),
			MAX_VALUE_BYTES,
		);
	});

	it.each(
		kvPactInteractions.filter(
			({ providerState }) => providerState === "the store cannot be reached",
		),
	)("RESP executor: $description", async (interaction) => {
		const executor = createRespExecutor({
			url: `redis://127.0.0.1:${await freePort()}`,
		});
		try {
			await verifyKvPactInteraction(interaction, executor);
		} finally {
			await executor.close();
		}
	});
});
