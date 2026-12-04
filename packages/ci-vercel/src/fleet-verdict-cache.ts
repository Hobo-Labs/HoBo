/**
 * Fleet verdicts on the cache (ADR-0180): the store of `@hobo/ci-gh-actions`
 * bound to the relay's ephemeral state, under three keys per repository: each
 * enrolled reporter's last report (until it expires), each reporter's state
 * (a day after its last report) and the repository's allowance (a day from
 * its window's start).
 *
 * After cache loss, the public read returns an empty blocked map. The next
 * accepted report establishes a new replay guard and allowance window.
 */
import {
	createFleetVerdictStore,
	type FleetVerdictKv,
	type FleetVerdictStore,
} from "@hobo/ci-gh-actions";
import { relayCacheKeys, relayTtlUntil } from "@hobo/ci-gh-actions/relay-cache";
import type {
	EphemeralKey,
	EphemeralStatePort,
	EphemeralVersion,
} from "@hobo/core";

/** The relay's ephemeral state as the verdict store's key/value binding. */
function cacheKv(
	state: EphemeralStatePort,
	now: () => number,
): FleetVerdictKv<EphemeralKey, EphemeralVersion> {
	return {
		getMany: (keys) => state.getMany(keys),
		write: async (key, value, ttlMs, expected) => {
			const nowMs = now();
			const ttl = relayTtlUntil(nowMs + ttlMs, nowMs);
			const written =
				expected === undefined
					? await state.putIfAbsent(key, value, ttl)
					: await state.compareAndSet(key, expected, value, ttl);
			return written.applied;
		},
	};
}

export function createCacheFleetVerdicts(options: {
	state: EphemeralStatePort;
	environment: string;
	now?: () => number;
}): FleetVerdictStore {
	const keys = relayCacheKeys(options.environment);
	const now = options.now ?? Date.now;
	return createFleetVerdictStore({
		kv: cacheKv(options.state, now),
		keys: {
			verdict: keys.fleetVerdict,
			reporter: keys.fleetReporter,
			allowance: keys.fleetAllowance,
		},
		now,
	});
}
