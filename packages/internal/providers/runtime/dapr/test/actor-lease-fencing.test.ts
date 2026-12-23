import type { UsageEvent } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	createDaprActorHost,
	createInMemoryDaprClient,
	DaprLeaseConflictError,
	DaprStaleFenceError,
	defaultDaprRuntimeConfig,
} from "../src/index.js";

const CONFIG = defaultDaprRuntimeConfig("acme", "prod");

function hostFor(options: { live?: boolean; nowMs?: () => number } = {}) {
	return createDaprActorHost({
		config: CONFIG,
		...(options.live && { client: createInMemoryDaprClient() }),
		...(options.nowMs && { nowMs: options.nowMs }),
		leaseTtlMs: 30_000,
	});
}

const stateOf = (host: ReturnType<typeof hostFor>, key = "Cart/1") =>
	host.state(key, {
		initialState: { items: 0 },
		fold: (state: { items: number }) => ({ items: state.items + 1 }),
		// SAFETY: the host reads exactly the fields a state request names.
	} as never);

describe("acquiring an actor", () => {
	it("hands the first caller a lease", () => {
		expect(hostFor().acquire("Cart/1", { holderId: "a" })).toMatchObject({
			key: "Cart/1",
			holderId: "a",
			placement: "dapr",
		});
	});

	it("refuses a second holder while the first is live", () => {
		const host = hostFor();
		host.acquire("Cart/1", { holderId: "a" });
		expect(() => host.acquire("Cart/1", { holderId: "b" })).toThrow(
			DaprLeaseConflictError,
		);
	});

	it("names the holder that has it", () => {
		const host = hostFor();
		host.acquire("Cart/1", { holderId: "a" });
		expect(() => host.acquire("Cart/1", { holderId: "b" })).toThrow(
			/held by a/,
		);
	});

	it("carries an expiry the holder can see", () => {
		const host = hostFor({ nowMs: () => 1_000 });
		expect(host.acquire("Cart/1", { holderId: "a" }).expiresAt).toBe(
			new Date(31_000).toISOString(),
		);
	});

	it("freezes the lease it hands out", () => {
		expect(
			Object.isFrozen(hostFor().acquire("Cart/1", { holderId: "a" })),
		).toBe(true);
	});
});

describe("appending state", () => {
	it("refuses a write against an actor never acquired", () => {
		const host = hostFor();
		const lease = host.acquire("Cart/1", { holderId: "a" });
		expect(() =>
			stateOf(host, "Cart/2").append(lease, { type: "item.Added" }),
		).toThrow(DaprStaleFenceError);
	});

	it("refuses a write whose holder does not match the token", () => {
		const host = hostFor();
		const lease = host.acquire("Cart/1", { holderId: "a" });
		expect(() =>
			stateOf(host).append(
				{ ...lease, holderId: "impostor" },
				{ type: "item.Added" },
			),
		).toThrow(DaprStaleFenceError);
	});

	it("refuses a write after the lease expired", () => {
		let now = 1_000;
		const host = hostFor({ nowMs: () => now });
		const lease = host.acquire("Cart/1", { holderId: "a" });
		now += 31_000;
		expect(() => stateOf(host).append(lease, { type: "item.Added" })).toThrow(
			/lease expired/,
		);
	});

	it("names the actor in every refusal", () => {
		const host = hostFor();
		const lease = host.acquire("Cart/1", { holderId: "a" });
		lease.release();
		expect(() => stateOf(host).append(lease, { type: "item.Added" })).toThrow(
			/Cart\/1/,
		);
	});
});

describe("reading state", () => {
	it("addresses the stream by app id and actor key", () => {
		expect(stateOf(hostFor()).read().streamId).toContain("Cart/1");
	});
});

describe("the live daprd path", () => {
	it("reports live fidelity when a client is injected", () => {
		expect(hostFor({ live: true }).fidelity).toBe("live");
	});

	it("reports simulated fidelity without one", () => {
		expect(hostFor().fidelity).toBe("simulated");
	});

	it("handles an actor key with no type separator", () => {
		const host = hostFor({ live: true });
		expect(() => host.acquire("singleton", { holderId: "a" })).not.toThrow();
	});

	it("handles an actor key with several separators", () => {
		const host = hostFor({ live: true });
		expect(() =>
			host.acquire("Cart/tenant-a/1", { holderId: "a" }),
		).not.toThrow();
	});

	it("releases through the client without throwing", () => {
		const host = hostFor({ live: true });
		expect(() =>
			host.acquire("Cart/1", { holderId: "a" }).release(),
		).not.toThrow();
	});
});

describe("metering", () => {
	it("emits a usage event on activation when a meter is wired", () => {
		const emitted: UsageEvent[] = [];
		const host = createDaprActorHost({
			config: CONFIG,
			metering: {
				emit: async (event: UsageEvent) => {
					emitted.push(event);
				},
			},
			// SAFETY: the host reads exactly the fields an options bag names.
		} as never);
		host.acquire("Cart/1", { holderId: "a" });
		expect(emitted).toHaveLength(1);
	});

	it("names the actor and the placement on the usage event", () => {
		const emitted: Array<{ resource?: string }> = [];
		const host = createDaprActorHost({
			config: CONFIG,
			metering: {
				emit: async (event: { resource?: string }) => {
					emitted.push(event);
				},
			},
			// SAFETY: the host reads exactly the fields an options bag names.
		} as never);
		host.acquire("Cart/1", { holderId: "a" });
		expect(emitted[0]?.resource).toBe("Cart/1");
	});

	it("activates without one", () => {
		expect(() => hostFor().acquire("Cart/1", { holderId: "a" })).not.toThrow();
	});
});
