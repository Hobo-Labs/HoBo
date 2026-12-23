import {
	actorHostSuite,
	actorSingleWriterSuite,
	type CreateActorHostUnderTest,
	type OpenFencedStreamStore,
	streamFencingSuite,
	workflowJournalReopenSuite,
} from "@hobo/testing-conformance/runtime-authoring";
import { describe } from "vitest";
import {
	createInMemoryActorHost,
	createManualActorClock,
} from "../../src/actor-host/in-memory.js";
import {
	collectStream,
	createRuntimeLocalEventStore,
} from "../../src/index.js";

const createHost: CreateActorHostUnderTest = ({ leaseTtlMs }) => {
	const clock = createManualActorClock();
	return {
		host: createInMemoryActorHost({ clock, leaseTtlMs }),
		advanceClock: (deltaMs) => {
			clock.advance(deltaMs);
		},
	};
};

const openStreamStore: OpenFencedStreamStore = (dataDir) => {
	const store = createRuntimeLocalEventStore({ dataDir });
	const write = async (
		streamId: string,
		expectedSeq: number,
		types: readonly string[],
		fence?: bigint,
	) => {
		await store.append(
			streamId,
			types.map((type) => ({ type, data: {} })),
			{
				expectedSeq,
				actor: { kind: "system", id: "writer" },
				tenant: "acme",
				...(fence === undefined ? undefined : { fenceToken: fence }),
			},
		);
	};
	return {
		append: (streamId, expectedRevision, types) =>
			write(streamId, expectedRevision, types),
		appendFenced: write,
		claim: (streamId) =>
			(store.getStreamHead?.(streamId)?.ownerEpoch ?? 0n) + 1n,
		read: (streamId) => collectStream(store, streamId),
		head: (streamId) => store.getStreamHead?.(streamId),
		close: () => store.close(),
	};
};

describe("the runtime-local SQLite event store", () => {
	streamFencingSuite(openStreamStore);
});

describe("the runtime-local in-memory actor host", () => {
	actorHostSuite(createHost);
});

describe("@hobo/runtime-core actors on the runtime-local in-memory actor host", () => {
	actorSingleWriterSuite(createHost);
});

describe("@hobo/runtime-core workflows over a reopened runtime-local SQLite store", () => {
	workflowJournalReopenSuite((dataDir) =>
		createRuntimeLocalEventStore({ dataDir }),
	);
});
