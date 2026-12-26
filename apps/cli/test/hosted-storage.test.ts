import type { UsageEvent } from "@hobo/core";
import { BillingDeniedError } from "@hobo/economics-billing";
import { expect, it } from "vitest";
import {
	createStorageMeter,
	type StorageDatabase,
} from "../src/hosted-storage.js";

const HOUR = 3_600_000;
const NOON = Date.parse("2026-11-30T12:00:00Z");

function metered(
	measureBytes: StorageDatabase["measureBytes"] = async () => 720_000_000_000,
) {
	const emitted: UsageEvent[] = [];
	const failures: string[] = [];
	const ledger = {
		nowMs: NOON + 60_000,
		failure: undefined as Error | undefined,
	};
	const pass = createStorageMeter({
		databases: [{ tenantId: "acme", resource: "db-1", measureBytes }],
		billing: {
			async emit(event) {
				if (ledger.failure) throw ledger.failure;
				emitted.push(event);
			},
		},
		nowMs: () => ledger.nowMs,
		onFailure: (resource, message) => failures.push(`${resource}: ${message}`),
	});
	const sample = (signal = new AbortController().signal) => pass(signal);
	return { emitted, failures, ledger, sample };
}

it("bills one hour of a month for each hour it samples", async () => {
	const { emitted, ledger, sample } = metered();
	await sample();
	await sample();
	ledger.nowMs += HOUR;
	await sample();
	expect(
		emitted.map(({ usageKey, eventType, unit, quantity }) => [
			usageKey,
			eventType,
			unit,
			quantity,
		]),
	).toEqual([
		[
			"storage:db-1:2026-11-30T12:00:00.000Z",
			"resource.storage",
			"gb-month",
			1,
		],
		[
			"storage:db-1:2026-11-30T13:00:00.000Z",
			"resource.storage",
			"gb-month",
			1,
		],
	]);
});

it("keeps an hour the ledger missed and records it when the ledger answers", async () => {
	const { emitted, failures, ledger, sample } = metered();
	ledger.failure = new Error("ledger down");
	await sample();
	ledger.nowMs += HOUR;
	await sample();
	ledger.failure = undefined;
	await sample();
	expect(emitted.map(({ timestamp }) => timestamp)).toEqual([
		"2026-11-30T12:00:00.000Z",
		"2026-11-30T13:00:00.000Z",
	]);
	expect(new Set(failures)).toEqual(new Set(["db-1: ledger down"]));
});

it("does not repeat usage the ledger refuses", async () => {
	const { emitted, failures, ledger, sample } = metered();
	ledger.failure = new BillingDeniedError("usage-conflict", "other usage");
	await sample();
	ledger.failure = undefined;
	await sample();
	expect(emitted).toEqual([]);
	expect(failures).toEqual(["db-1: other usage"]);
});

it("measures again when the database did not answer", async () => {
	let down = true;
	const { emitted, failures, sample } = metered(async () => {
		if (down) throw new Error("no answer");
		return 0;
	});
	await sample();
	down = false;
	await sample();
	expect(failures).toEqual(["db-1: no answer"]);
	expect(emitted).toHaveLength(1);
});

it("does not start another reading after the host begins to stop", async () => {
	const read: string[] = [];
	const stop = new AbortController();
	const database = (resource: string): StorageDatabase => ({
		tenantId: "acme",
		resource,
		async measureBytes() {
			read.push(resource);
			stop.abort();
			return 0;
		},
	});
	await createStorageMeter({
		databases: Array.from({ length: 40 }, (_, index) =>
			database(`db-${index}`),
		),
		billing: { emit: async () => {} },
		nowMs: () => NOON,
		onFailure: () => {},
	})(stop.signal);
	expect(read.length).toBeLessThanOrEqual(8);
});
