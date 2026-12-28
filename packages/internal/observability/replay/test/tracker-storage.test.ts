import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";
import { buildCorrelation } from "../src/correlation.js";
import { buildEvidencePack } from "../src/evidence.js";
import { evaluateRecordingPolicy } from "../src/policy.js";
import { createReplayService } from "../src/service.js";
import {
	createFilesystemDualFixtures,
	createMemoryDualFixtures,
} from "../src/storage.js";
import {
	createDefaultLocalTracker,
	createFixtureRecordEngine,
	createTracker,
} from "../src/tracker.js";
import { REPLAY_SCHEMA_VERSION, type RrwebEvent } from "../src/types.js";

function mustSession<T>(session: T | undefined): T {
	assert(session, "expected the tracker to have ended a session");
	return session;
}

describe("tracker + dual fixtures", () => {
	it("local path records, stores, and ends with zero extra config", async () => {
		const fixtures = createMemoryDualFixtures();
		const tracker = createDefaultLocalTracker({
			store: fixtures.blobs,
			index: fixtures.index,
			seedEvents: [
				{
					type: 2,
					timestamp: 1000,
					data: { tagName: "div", textContent: "ok" },
				},
			],
		});
		expect(tracker.enabled).toBe(true);
		expect(tracker.decision.reason).toBe("local-default-on");
		await tracker.flush();
		const ended = await tracker.stop();
		expect(ended?.status).toBe("ended");
		expect(ended?.chunkCount).toBeGreaterThan(0);

		const listed = await fixtures.index.list({
			stationId: "station:local",
		});
		expect(listed.some((s) => s.id === tracker.sessionId)).toBe(true);
	});

	it("HOBO_REPLAY=0 kill switch disables cleanly", async () => {
		const fixtures = createMemoryDualFixtures();
		const tracker = createDefaultLocalTracker({
			store: fixtures.blobs,
			index: fixtures.index,
			env: { HOBO_REPLAY: "0" },
		});
		expect(tracker.enabled).toBe(false);
		expect(tracker.decision.reason).toBe("env-kill");
		const ended = await tracker.stop();
		expect(ended).toBeUndefined();
	});

	it("production default off unless sampled/flagged", () => {
		const off = evaluateRecordingPolicy({
			isolationClass: "production",
		});
		expect(off.enabled).toBe(false);
		expect(off.reason).toBe("production-default-off");

		const on = evaluateRecordingPolicy({
			isolationClass: "production",
			flagEnabled: true,
			sampleRate: 1,
			sampleUnit: 0,
		});
		expect(on.enabled).toBe(true);
	});

	it("masks sensitive input before blob store", async () => {
		const fixtures = createMemoryDualFixtures();
		const tracker = createTracker({
			correlation: buildCorrelation({ stationId: "station:local" }),
			store: fixtures.blobs,
			index: fixtures.index,
			engine: createFixtureRecordEngine([
				{
					type: 3,
					timestamp: 1,
					data: {
						tagName: "input",
						type: "password",
						attributes: { type: "password" },
						value: "hunter2",
						textContent: "hunter2",
					},
				},
			]),
			batchSize: 1,
		});
		await tracker.flush();
		const session = await tracker.stop();
		expect(session?.chunkCount).toBe(1);
		const rec = await fixtures.index.get(tracker.sessionId);
		expect(JSON.stringify(rec)).not.toContain("hunter2");
	});

	it("filesystem dual fixtures work offline", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-replay-"));
		try {
			const fixtures = createFilesystemDualFixtures(dir);
			const tracker = createDefaultLocalTracker({
				store: fixtures.blobs,
				index: fixtures.index,
				seedEvents: [{ type: 2, timestamp: 1, data: { tagName: "html" } }],
			});
			await tracker.flush();
			const ended = await tracker.stop();
			const loaded = await fixtures.index.get(tracker.sessionId);
			expect(loaded?.id).toBe(ended?.id);
			expect(loaded?.status).toBe("ended");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fails closed on duplicate filesystem chunk writers", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-replay-writer-"));
		try {
			const fixtures = createFilesystemDualFixtures(dir);
			const tracker = createDefaultLocalTracker({
				store: fixtures.blobs,
				index: fixtures.index,
				seedEvents: [],
			});
			await tracker.flush();
			const chunk = {
				schemaVersion: REPLAY_SCHEMA_VERSION,
				sessionId: tracker.sessionId,
				seq: 0,
				contentHash: `sha256:${"a".repeat(64)}` as const,
				byteSize: 10,
				blobRef: "fs:fixture.json",
				createdAt: new Date(0).toISOString(),
			};
			await fixtures.index.appendChunkMeta(tracker.sessionId, chunk);
			await expect(
				fixtures.index.appendChunkMeta(tracker.sessionId, chunk),
			).rejects.toMatchObject({ code: "replay-writer-conflict" });
			expect(await fixtures.index.listChunks(tracker.sessionId)).toEqual([
				chunk,
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses filesystem blob refs that leave the blob directory", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-replay-traversal-"));
		try {
			const fixtures = createFilesystemDualFixtures(join(dir, "store"));
			mkdirSync(join(dir, "outside"));
			writeFileSync(
				join(dir, "outside", "secret.json"),
				JSON.stringify([{ type: 3, timestamp: 1, data: { leaked: true } }]),
			);
			expect(
				await fixtures.blobs.get("fs:../../outside/secret.json"),
			).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("sessions started in the same millisecond get different ids", () => {
		const fixtures = createMemoryDualFixtures();
		const start = () =>
			createTracker({
				correlation: buildCorrelation({ stationId: "station:local" }),
				store: fixtures.blobs,
				index: fixtures.index,
				now: () => "2026-01-01T00:00:00.000Z",
			}).sessionId;
		expect(start()).not.toBe(start());
	});

	it("erasing a filesystem session removes its chunks and unshared blobs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-replay-erase-"));
		try {
			const service = createReplayService({ rootDir: dir });
			const record = async (seedEvents: readonly RrwebEvent[]) => {
				const tracker = service.startRecording({ seedEvents });
				await tracker.flush();
				await tracker.stop();
				return tracker.sessionId;
			};
			const refsOf = async (sessionId: string) =>
				(await service.store.index.listChunks(sessionId)).map(
					(chunk) => chunk.blobRef,
				);
			const shared = [{ type: 2, timestamp: 1, data: { tagName: "html" } }];
			const uniqueId = await record([
				{ type: 3, timestamp: 2, data: { text: "erase-me" } },
			]);
			const sharedId = await record(shared);
			const keptId = await record(shared);
			const uniqueRefs = await refsOf(uniqueId);
			expect(uniqueRefs).toHaveLength(1);
			expect(await refsOf(sharedId)).toEqual(await refsOf(keptId));

			expect((await service.erase(uniqueId))?.status).toBe("erased");
			await service.erase(sharedId);
			expect(await service.store.index.get(uniqueId)).toMatchObject({
				status: "erased",
				chunkCount: 0,
				totalBytes: 0,
			});
			expect(await refsOf(uniqueId)).toEqual([]);
			expect(await refsOf(sharedId)).toEqual([]);
			for (const ref of uniqueRefs) {
				expect(await service.store.blobs.get(ref)).toBeUndefined();
			}
			const kept = await service.open(keptId);
			assert(kept.ok);
			expect(kept.payload.events).toEqual(shared);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("links errors and builds evidence pack", async () => {
		const service = createReplayService({ memory: true });
		const tracker = service.startRecording({
			seedEvents: [
				{ type: 2, timestamp: 10, data: { tagName: "div" } },
				{ type: 3, timestamp: 20, data: { source: 1 } },
			],
		});
		await tracker.linkError("err-42", "evt-control-1");
		tracker.noteFlagExposure("hobo.session-replay");
		await tracker.flush();
		const ended = await tracker.stop();
		expect(ended?.correlation.errorId).toBe("err-42");
		expect(ended?.correlation.harnessFlagKeys).toContain("hobo.session-replay");

		const summary = await service.summarize(tracker.sessionId);
		expect(summary).toContain("err-42");

		const pack = buildEvidencePack({
			session: mustSession(ended),
			recording: [{ type: 2, timestamp: 10, data: { tagName: "div" } }],
			playwrightRefs: ["trace.zip"],
			assertionLog: ["checkout failed"],
		});
		expect(pack.schemaVersion).toBe("hobo.replay-evidence/v1");
		expect(pack.playwrightRefs).toContain("trace.zip");
	});
});

it("drains automatic writes in order before concurrent stops publish the final session", async () => {
	const fixtures = createMemoryDualFixtures();
	const lifecycle: string[] = [];
	const tracker = createTracker({
		correlation: buildCorrelation({ stationId: "station:local" }),
		index: fixtures.index,
		store: {
			...fixtures.blobs,
			async put(...args) {
				await Promise.resolve();
				return fixtures.blobs.put(...args);
			},
		},
		batchSize: 1,
		now: () => "2026-01-01T00:00:00.000Z",
		engine: createFixtureRecordEngine(
			[1, 2].map((timestamp) => ({ type: 3, timestamp, data: { source: 5 } })),
		),
		onEvent: (event) => lifecycle.push(event.type),
	});
	const results = await Promise.all([tracker.stop(), tracker.stop()]);
	expect(results[0]?.chunkCount).toBe(2);
	expect(results[1]).toEqual(results[0]);
	expect(lifecycle).toEqual([
		"replay.Started",
		"replay.ChunkIngested",
		"replay.ChunkIngested",
		"replay.Ended",
	]);
	expect(
		(await fixtures.index.listChunks(tracker.sessionId)).map(
			(c) => c.createdAt,
		),
	).toEqual(["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
});

it("serializes error links on both sides of the final session write", async () => {
	const { index, blobs } = createMemoryDualFixtures();
	const lifecycle: string[] = [];
	let firstRead = true;
	const tracker = createTracker({
		correlation: buildCorrelation({ stationId: "station:local" }),
		store: blobs,
		index: {
			...index,
			async get(id) {
				const snapshot = await index.get(id);
				if (firstRead) {
					firstRead = false;
					await setImmediate();
				}
				return snapshot;
			},
		},
		flushIntervalMs: 0,
		engine: createFixtureRecordEngine([
			{ type: 3, timestamp: 1, data: { source: 5 } },
		]),
		onEvent: (event) => lifecycle.push(event.type),
	});
	const [, ended] = await Promise.all([
		tracker.linkError("before"),
		tracker.stop(),
		tracker.linkError("after"),
	]);
	expect(ended?.correlation.errorId).toBe("before");
	expect(ended?.chunkCount).toBe(1);
	expect(await index.get(tracker.sessionId)).toEqual({
		...ended,
		correlation: { ...ended?.correlation, errorId: "after" },
	});
	expect(lifecycle).toEqual([
		"replay.Started",
		"replay.ErrorLinked",
		"replay.ChunkIngested",
		"replay.Ended",
		"replay.ErrorLinked",
	]);
});

it.each(["replay.ErrorLinked", "replay.Ended"])(
	"isolates a throwing %s listener from later index writes",
	async (type) => {
		const { index, blobs } = createMemoryDualFixtures();
		let fail = true;
		const tracker = createTracker({
			correlation: buildCorrelation({ stationId: "station:local" }),
			store: blobs,
			index,
			flushIntervalMs: 0,
			onEvent(event) {
				if (event.type === type && fail) {
					fail = false;
					throw new Error("listener failed");
				}
			},
		});
		const results = await Promise.allSettled([
			tracker.linkError("before"),
			tracker.stop(),
			tracker.linkError("after"),
		]);
		expect(results.map((result) => result.status)).toEqual(
			type === "replay.ErrorLinked"
				? ["rejected", "fulfilled", "fulfilled"]
				: ["fulfilled", "rejected", "fulfilled"],
		);
		expect(await index.get(tracker.sessionId)).toMatchObject({
			status: "ended",
			correlation: { errorId: "after" },
		});
	},
);

it.each(["get", "upsert"] as const)(
	"allows a queued retry and stop after an error link fails at index.%s",
	async (operation) => {
		const { index, blobs } = createMemoryDualFixtures();
		const correlation = buildCorrelation({ stationId: "station:local" });
		const lifecycle: string[] = [];
		const tracker = createTracker({
			correlation,
			store: blobs,
			index,
			flushIntervalMs: 0,
			onEvent: (event) => lifecycle.push(event.type),
		});
		await tracker.flush();
		const failure = new Error("index unavailable");
		vi.spyOn(index, operation).mockRejectedValueOnce(failure);
		const [, , ended] = await Promise.all([
			expect(tracker.linkError("failed", "discard")).rejects.toBe(failure),
			tracker.linkError("retry"),
			tracker.stop(),
		]);
		expect(ended?.correlation).toEqual({ ...correlation, errorId: "retry" });
		expect(await index.get(tracker.sessionId)).toEqual(ended);
		expect(lifecycle).toEqual([
			"replay.Started",
			"replay.ErrorLinked",
			"replay.Ended",
		]);
	},
);

it("keeps chunk storage failures visible through error links and stop", async () => {
	const { index, blobs } = createMemoryDualFixtures();
	const tracker = createTracker({
		correlation: buildCorrelation({ stationId: "station:local" }),
		store: {
			...blobs,
			async put() {
				throw new Error("chunk failed");
			},
		},
		index,
		flushIntervalMs: 0,
		engine: createFixtureRecordEngine([
			{ type: 3, timestamp: 1, data: { source: 5 } },
		]),
	});
	await expect(tracker.flush()).rejects.toThrow("chunk failed");
	await expect(tracker.linkError("later")).rejects.toThrow("chunk failed");
	await expect(tracker.stop()).rejects.toThrow("chunk failed");
	expect(await index.get(tracker.sessionId)).toMatchObject({
		status: "recording",
		chunkCount: 0,
	});
});
