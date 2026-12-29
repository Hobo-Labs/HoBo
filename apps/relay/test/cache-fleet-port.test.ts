import { parseEphemeralKey, parseEphemeralTtlMs } from "@hobo/core";
import {
	createMemoryRedisExecutor,
	createRedisEphemeralState,
} from "@hobo/data-kv";
import { describe, expect, it, vi } from "vitest";
import { parseCacheOffers } from "../config/cache-offers.js";
import { createCacheFleet } from "../core/cache-fleet.js";
import type {
	CacheBackendId,
	OpenedCacheBackend,
} from "../platform/cache-backend.js";
import { loadCostTables } from "../platform/cache-backend.js";

function member(id: CacheBackendId, close: () => Promise<void>) {
	return {
		binding: { id, kind: "redis-protocol", names: [] },
		state: createRedisEphemeralState({ executor: createMemoryRedisExecutor() }),
		units: ["commands"],
		usage: () => ({ commands: 0 }),
		close: vi.fn(close),
	} satisfies OpenedCacheBackend;
}

describe("the cache fleet's port", () => {
	it("routes expire to the active member, and closes every member", async () => {
		const valkey = member("valkey", async () => undefined);
		const redis = member("redis", async () => {
			throw new Error("socket already closed");
		});
		let now = 1_700_000_000_000;
		const fleet = createCacheFleet({
			loadCostTables,
			backends: [valkey, redis],
			environment: "test",
			offers: parseCacheOffers(undefined),
			now: () => now,
			log: () => undefined,
			scheduleActivation: async () => undefined,
			sleep: async (ms) => {
				now += ms;
			},
		});
		const key = parseEphemeralKey("k");
		const ttl = parseEphemeralTtlMs(60_000);
		await fleet.state.putIfAbsent(key, "v", ttl);
		await fleet.state.expire(key, ttl);
		const active = fleet.activeId() === "redis" ? redis : valkey;
		expect(await active.state.get(key)).toMatchObject({ value: "v" });
		await expect(fleet.close()).resolves.toBeUndefined();
		expect(valkey.close).toHaveBeenCalledOnce();
		expect(redis.close).toHaveBeenCalledOnce();
	});
});
