import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
	collectStream,
	createManualClock,
	createRuntimeLocalEventStore,
} from "../../src/index.js";
import { runAppendCrasher } from "../fixtures/run-append-crasher.js";

describe("runtime-local EventStore durability", () => {
	it("orderedReplayAfterReopen keeps contiguous seq across streams", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "hobo-es-dur-"));
		const clock = createManualClock("2026-06-26T00:00:00.000Z");
		const first = createRuntimeLocalEventStore({ dataDir, clock });
		await first.append(
			"durability:stream-a",
			[{ type: "load.Started", data: { n: 1 } }],
			appendOptions(0),
		);
		await first.append(
			"durability:stream-b",
			[{ type: "load.Started", data: { n: 2 } }],
			appendOptions(0),
		);
		first.close();

		const reopened = createRuntimeLocalEventStore({ dataDir, clock });
		const streamA = await collectStream(reopened, "durability:stream-a");
		const streamB = await collectStream(reopened, "durability:stream-b");
		expect(streamA.map((event) => event.seq)).toEqual([1]);
		expect(streamB.map((event) => event.seq)).toEqual([1]);
		reopened.close();
		rmSync(dataDir, { recursive: true, force: true });
	});

	it("dedupSurvivesReopen", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "hobo-es-dedup-"));
		const clock = createManualClock();
		const event = {
			type: "payment.Captured",
			data: { amount: 99 },
			meta: { idempotencyKey: "pay-1" },
		};
		const first = createRuntimeLocalEventStore({ dataDir, clock });
		await first.append("durability:pay", [event], appendOptions(0));
		first.close();

		const reopened = createRuntimeLocalEventStore({ dataDir, clock });
		const retry = await reopened.append(
			"durability:pay",
			[event],
			appendOptions(0),
		);
		expect(retry.appended).toHaveLength(0);
		expect(retry.deduped).toHaveLength(1);
		reopened.close();
		rmSync(dataDir, { recursive: true, force: true });
	});

	it("replayEqualsLive", async () => {
		const { store } = tempStore();
		await store.append(
			"durability:fold",
			[
				{ type: "cart.ItemAdded", data: { sku: "a" } },
				{ type: "cart.ItemAdded", data: { sku: "b" } },
			],
			appendOptions(0),
		);
		const live = await store.fold("durability:fold", {
			initialState: { items: [] as string[] },
			handlers: {
				"cart.ItemAdded": (state, event) => ({
					items: [
						...state.items,
						String((event.data as { sku?: string }).sku ?? ""),
					],
				}),
			},
		});
		const replay = await store.fold("durability:fold", {
			initialState: { items: [] as string[] },
			handlers: {
				"cart.ItemAdded": (state, event) => ({
					items: [
						...state.items,
						String((event.data as { sku?: string }).sku ?? ""),
					],
				}),
			},
		});
		expect(replay.state).toEqual(live.state);
		expect(replay.seq).toBe(live.seq);
		store.close();
	});

	it("crashMidAppendAtomicity survives SIGKILL with whole batches only", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "hobo-es-crash-"));
		try {
			runAppendCrasher(dataDir, 1);
			const store = createRuntimeLocalEventStore({
				dataDir,
				clock: createManualClock(),
			});
			try {
				const events = await collectStream(store, "durability:crash");
				expect(events).toHaveLength(9);
				for (const [index, event] of events.entries()) {
					const batch = Math.floor(index / 3);
					expect(event).toMatchObject({
						seq: index + 1,
						correlationId: `batch-${batch}`,
						data: { batch, step: (index % 3) + 1 },
					});
				}
			} finally {
				store.close();
			}
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	}, 30_000);
});

function tempStore() {
	const dataDir = mkdtempSync(join(tmpdir(), "hobo-es-temp-"));
	return {
		store: createRuntimeLocalEventStore({
			dataDir,
			clock: createManualClock("2026-06-26T00:00:00.000Z"),
		}),
		dataDir,
	};
}

function appendOptions(expectedSeq: number) {
	return {
		expectedSeq,
		actor: { kind: "system" as const, id: "durability" },
		tenant: "durability-tenant",
	};
}
