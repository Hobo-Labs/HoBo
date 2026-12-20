import {
	actorSingleWriterSuite,
	workflowJournalReopenSuite,
} from "@hobo/testing-conformance/runtime-authoring";
import { describe } from "vitest";
import {
	createInMemoryActorHost,
	createManualActorClock,
} from "../../src/actor-host/in-memory.js";
import { createRuntimeLocalEventStore } from "../../src/index.js";

describe("@hobo/runtime-core actors on the runtime-local in-memory actor host", () => {
	actorSingleWriterSuite(({ leaseTtlMs }) => {
		const clock = createManualActorClock();
		return {
			host: createInMemoryActorHost({ clock, leaseTtlMs }),
			advanceClock: (deltaMs) => {
				clock.advance(deltaMs);
			},
		};
	});
});

describe("@hobo/runtime-core workflows over a reopened runtime-local SQLite store", () => {
	workflowJournalReopenSuite((dataDir) =>
		createRuntimeLocalEventStore({ dataDir }),
	);
});
