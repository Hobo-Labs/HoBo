import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEventStoreConformance } from "@hobo/testing-conformance";
import { describe, expect, it } from "vitest";
import {
	collectStream,
	createManualClock,
	createRuntimeLocalEventStore,
} from "../../src/index.js";
import { runAppendCrasher } from "../fixtures/run-append-crasher.js";

function conformanceDataDir(): string {
	return mkdtempSync(join(tmpdir(), "hobo-es-conformance-"));
}

describe("@hobo/runtime-local EventStore conformance", () => {
	it("reports pass for every runtime-local assertion", async () => {
		const report = await runEventStoreConformance(
			(options) =>
				createRuntimeLocalEventStore({
					dataDir: options?.dataDir ?? conformanceDataDir(),
					clock: createManualClock("2026-06-26T00:00:00.000Z"),
				}),
			{
				backend: "runtime-local",
				dataDirFactory: conformanceDataDir,
				removeDataDir: (dir) => rmSync(dir, { recursive: true, force: true }),
				crashProbe: async (createStore, dataDir) => {
					const acked = await runAppendCrasher(dataDir);
					const store = createStore({ dataDir, clock: createManualClock() });
					try {
						const events = await collectStream(store, "durability:crash");
						if (acked.length < 3) {
							return false;
						}
						for (const seq of acked) {
							if (!events.some((event) => event.seq === seq)) {
								return false;
							}
						}
						const groups = new Map<string, number>();
						for (const event of events) {
							if (!event.correlationId) {
								continue;
							}
							groups.set(
								event.correlationId,
								(groups.get(event.correlationId) ?? 0) + 1,
							);
						}
						for (const count of groups.values()) {
							if (count !== 0 && count !== 3) {
								return false;
							}
						}
						return events.every((event, index) => event.seq === index + 1);
					} finally {
						store.close();
					}
				},
			},
		);

		expect(report).toEqual({
			contract: "hobo.camp-eventstore-runtime-port/v1",
			backend: "runtime-local",
			assertions: {
				seqConditionalAppend: "pass",
				idempotencyKeyDedup: "pass",
				idempotencyCollisionScopedPerStream: "pass",
				poisonEventQuarantine: "pass",
				orderedReplayAfterReopen: "pass",
				dedupSurvivesReopen: "pass",
				replayEqualsLive: "pass",
				crashMidAppendAtomicity: "pass",
			},
		});
	}, 60_000);
});
