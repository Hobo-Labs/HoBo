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
					runAppendCrasher(dataDir, 2);
					const store = createStore({ dataDir, clock: createManualClock() });
					try {
						const events = await collectStream(store, "durability:crash");
						return (
							events.length === 9 &&
							events.every(
								(event, index) =>
									event.seq === index + 1 &&
									event.correlationId === `batch-${Math.floor(index / 3)}`,
							)
						);
					} finally {
						store.close();
					}
				},
			},
		);

		expect(Object.values(report.assertions)).not.toContain("fail");
		expect(report).toMatchObject({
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
