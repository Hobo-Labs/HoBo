import { runMessagingConformance } from "@hobo/testing-conformance";
import { describe, expect, it } from "vitest";
import { defaultDaprRuntimeConfig } from "../src/config.js";
import { createInMemoryDaprClient } from "../src/dapr-client.js";
import { createDaprMessaging } from "../src/messaging.js";

describe("the Dapr messaging client", () => {
	it("passes the shared suite and reports dead-letter transfer as unsupported", async () => {
		const report = await runMessagingConformance(
			() =>
				createDaprMessaging({
					config: defaultDaprRuntimeConfig("conf", "camp"),
					client: createInMemoryDaprClient(),
				}),
			{ backend: "dapr-pubsub-live" },
		);
		expect(report.assertions).toEqual({
			publishConsumeAck: "pass",
			consumerGroupIsolation: "pass",
			exactlyOnceCapabilityGate: "pass",
			deadLetterMaxAttempts: "unsupported",
		});
	});
});
