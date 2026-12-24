import {
	actorHostSuite,
	actorSingleWriterSuite,
	type CreateActorHostUnderTest,
} from "@hobo/testing-conformance/runtime-authoring";
import { describe } from "vitest";
import { createDaprActorHost } from "../src/actor-host.js";
import { defaultDaprRuntimeConfig } from "../src/config.js";

const config = defaultDaprRuntimeConfig("conformance", "camp");

const createHost: CreateActorHostUnderTest = ({ leaseTtlMs }) => {
	let now = 1_000;
	return {
		host: createDaprActorHost({ config, leaseTtlMs, nowMs: () => now }),
		advanceClock: (deltaMs) => {
			now += deltaMs;
		},
	};
};

describe("the Dapr actor host", () => {
	actorHostSuite(createHost);
	actorSingleWriterSuite(createHost);
});
