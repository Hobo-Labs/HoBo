import {
	actorHostSuite,
	actorSingleWriterSuite,
	type CreateActorHostUnderTest,
} from "@hobo/testing-conformance/runtime-authoring";
import { describe } from "vitest";
import { createDaprActorHost } from "../src/actor-host.js";
import { defaultDaprRuntimeConfig } from "../src/config.js";
import { createInMemoryDaprClient } from "../src/dapr-client.js";

const config = defaultDaprRuntimeConfig("conformance", "camp");

const createHost =
	(fidelity: "simulated" | "live"): CreateActorHostUnderTest =>
	({ leaseTtlMs }) => {
		let now = 1_000;
		return {
			host: createDaprActorHost({
				config,
				leaseTtlMs,
				nowMs: () => now,
				...(fidelity === "live"
					? { client: createInMemoryDaprClient() }
					: undefined),
			}),
			advanceClock: (deltaMs) => {
				now += deltaMs;
			},
		};
	};

describe.each(["simulated", "live"] as const)(
	"the %s Dapr actor host",
	(fidelity) => {
		actorHostSuite(createHost(fidelity));
		actorSingleWriterSuite(createHost(fidelity));
	},
);
