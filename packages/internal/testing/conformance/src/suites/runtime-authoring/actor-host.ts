import { isJsonNumber } from "@hobo/core/json";
import type { ActorHost, FoldEvent } from "@hobo/runtime-core";
import { expect, it } from "vitest";

export interface ActorHostUnderTest {
	readonly host: ActorHost;
	advanceClock(deltaMs: number): void;
}

export type CreateActorHostUnderTest = (options: {
	leaseTtlMs: number;
}) => ActorHostUnderTest;

export interface ReopenableActorHost extends ActorHostUnderTest {
	reopen(): ActorHost;
	dispose(): void;
}

export type OpenReopenableActorHost = (options: {
	leaseTtlMs: number;
}) => ReopenableActorHost;

const LEASE_TTL_MS = 1000;

const ledger = {
	initialState: [] as readonly number[],
	fold: (state: readonly number[], event: FoldEvent) =>
		event.type === "entry.Recorded" && isJsonNumber(event.amount)
			? [...state, event.amount]
			: state,
};

const recorded = (amount: number) => ({ type: "entry.Recorded", amount });

export function actorHostSuite(createHost: CreateActorHostUnderTest): void {
	it("grants one live lease per key until its deadline", () => {
		const { host, advanceClock } = createHost({ leaseTtlMs: LEASE_TTL_MS });
		const first = host.acquire("ledger/a", { holderId: "worker-a" });
		expect(first).toMatchObject({
			key: "ledger/a",
			holderId: "worker-a",
			fenceToken: 1n,
		});

		for (const holderId of ["worker-a", "worker-b"])
			expect(() => host.acquire("ledger/a", { holderId })).toThrow(/conflict/i);
		expect(host.acquire("ledger/b", { holderId: "worker-b" }).fenceToken).toBe(
			1n,
		);

		advanceClock(LEASE_TTL_MS - 1);
		expect(() => host.acquire("ledger/a", { holderId: "worker-b" })).toThrow(
			/conflict/i,
		);
		advanceClock(1);
		expect(host.acquire("ledger/a", { holderId: "worker-b" }).fenceToken).toBe(
			2n,
		);
	});

	it("raises the fence on every grant and ignores a superseded release", () => {
		const { host } = createHost({ leaseTtlMs: LEASE_TTL_MS });
		const first = host.acquire("ledger/a", { holderId: "worker-a" });
		first.release();
		const second = host.acquire("ledger/a", { holderId: "worker-a" });
		expect(second.fenceToken).toBe(2n);

		first.release();
		expect(() => host.acquire("ledger/a", { holderId: "worker-b" })).toThrow(
			/conflict/i,
		);
		host.state("ledger/a", ledger).append(second, recorded(1));
		expect(host.state("ledger/a", ledger).read().state).toEqual([1]);
	});

	it("replays appended events in order for every handle of a key", () => {
		const { host } = createHost({ leaseTtlMs: LEASE_TTL_MS });
		const writer = host.state("ledger/a", ledger);
		const reader = host.state("ledger/a", ledger);
		expect(reader.read()).toMatchObject({ seq: 0, state: [] });

		const lease = host.acquire("ledger/a", { holderId: "worker-a" });
		const event = recorded(1);
		expect(writer.append(lease, event)).toMatchObject({
			seq: 1,
			fenceToken: lease.fenceToken,
		});
		event.amount = 100;
		expect(reader.append(lease, recorded(2)).seq).toBe(2);

		for (const handle of [writer, reader, host.state("ledger/a", ledger)])
			expect(handle.read()).toMatchObject({ seq: 2, state: [1, 2] });
		expect(host.state("ledger/b", ledger).read()).toMatchObject({
			seq: 0,
			state: [],
		});
	});

	it("refuses released, expired and superseded writers without changing state", () => {
		const { host, advanceClock } = createHost({ leaseTtlMs: LEASE_TTL_MS });
		const state = host.state("ledger/a", ledger);
		const released = host.acquire("ledger/a", { holderId: "worker-a" });
		state.append(released, recorded(1));
		released.release();
		expect(() => state.append(released, recorded(100))).toThrow(
			/stale|expired/i,
		);

		const expired = host.acquire("ledger/a", { holderId: "worker-a" });
		advanceClock(LEASE_TTL_MS);
		expect(() => state.append(expired, recorded(100))).toThrow(
			/stale|expired/i,
		);

		const current = host.acquire("ledger/a", { holderId: "worker-a" });
		for (const superseded of [released, expired])
			expect(() => state.append(superseded, recorded(100))).toThrow(
				/stale|expired/i,
			);
		expect(state.append(current, recorded(2)).seq).toBe(2);
		expect(state.read()).toMatchObject({ seq: 2, state: [1, 2] });
	});

	it("scopes each fence to its own key", () => {
		const { host } = createHost({ leaseTtlMs: LEASE_TTL_MS });
		const a = host.acquire("ledger/a", { holderId: "worker" });
		const b = host.acquire("ledger/b", { holderId: "worker" });
		expect(a.fenceToken).toBe(b.fenceToken);

		const state = host.state("ledger/b", ledger);
		expect(() => state.append(a, recorded(100))).toThrow(/stale/i);
		expect(state.append(b, recorded(1)).seq).toBe(1);
		expect(state.read().state).toEqual([1]);
	});
}

export function actorHostReopenSuite(open: OpenReopenableActorHost): void {
	it("keeps state, live leases and fences after the host is reopened", () => {
		const subject = open({ leaseTtlMs: LEASE_TTL_MS });
		try {
			const before = subject.host.acquire("ledger/a", {
				holderId: "worker-a",
			});
			subject.host.state("ledger/a", ledger).append(before, recorded(1));

			const host = subject.reopen();
			const state = host.state("ledger/a", ledger);
			expect(state.read()).toMatchObject({ seq: 1, state: [1] });
			subject.advanceClock(LEASE_TTL_MS - 1);
			expect(() => host.acquire("ledger/a", { holderId: "worker-b" })).toThrow(
				/conflict/i,
			);

			subject.advanceClock(1);
			const after = host.acquire("ledger/a", { holderId: "worker-b" });
			expect(after.fenceToken).toBe(before.fenceToken + 1n);
			expect(() => state.append(before, recorded(100))).toThrow(
				/stale|expired/i,
			);
			expect(state.append(after, recorded(2)).seq).toBe(2);
			expect(state.read()).toMatchObject({ seq: 2, state: [1, 2] });
		} finally {
			subject.dispose();
		}
	});
}
