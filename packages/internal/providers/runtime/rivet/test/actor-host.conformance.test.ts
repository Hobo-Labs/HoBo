import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	actorHostReopenSuite,
	actorHostSuite,
	actorSingleWriterSuite,
	type OpenReopenableActorHost,
} from "@hobo/testing-conformance/runtime-authoring";
import { afterEach, describe } from "vitest";
import { createRivetActorHost } from "../src/actor-host.js";
import { createActorLocalJournal } from "../src/journal.js";

const opened: { dispose(): void }[] = [];
afterEach(() => {
	for (const subject of opened.splice(0)) subject.dispose();
});

const open: OpenReopenableActorHost = ({ leaseTtlMs }) => {
	const directory = mkdtempSync(join(tmpdir(), "hobo-rivet-conformance-"));
	const path = join(directory, "actor.sqlite");
	let now = 1_000;
	let journal = createActorLocalJournal(path);
	const createHost = () =>
		createRivetActorHost({ journal, leaseTtlMs, nowMs: () => now });
	return {
		host: createHost(),
		advanceClock: (deltaMs) => {
			now += deltaMs;
		},
		reopen: () => {
			journal.close();
			journal = createActorLocalJournal(path);
			return createHost();
		},
		dispose: () => {
			journal.close();
			rmSync(directory, { recursive: true, force: true });
		},
	};
};

const createHost: OpenReopenableActorHost = (options) => {
	const subject = open(options);
	opened.push(subject);
	return subject;
};

describe("the Rivet local-sqlite actor host", () => {
	actorHostSuite(createHost);
	actorHostReopenSuite(open);
});

describe("@hobo/runtime-core actors on the Rivet local-sqlite actor host", () => {
	actorSingleWriterSuite(createHost);
});
