import { compareInstants, parseInstant } from "@hobo/core/order";
import { assertTotalOrder, fc } from "@hobo/core/order-laws";
import { describe, expect, it } from "vitest";
import {
	compareLeaseCreation,
	compareLeasesNewestFirst,
	type LeaseCreation,
} from "../src/lease-order.js";

const createdAtTexts = [
	"2026-01-01T00:00:00Z",
	"2026-01-01T00:00:00.000Z",
	"2026-01-01T00:00:00.25Z",
	"2026-01-01T00:00:00.5Z",
	"2026-01-01T01:00:00+01:00",
	"2026-01-01T00:30:00+01:00",
	"2025-12-31T23:59:59.999Z",
];

const leaseCreation: fc.Arbitrary<LeaseCreation> = fc.record({
	createdAt: fc.constantFrom(...createdAtTexts),
	id: fc.constantFrom("lease-a", "lease-b", "lease-c"),
});

function sameCreation(left: LeaseCreation, right: LeaseCreation): boolean {
	return (
		left.id === right.id &&
		compareInstants(
			parseInstant(left.createdAt),
			parseInstant(right.createdAt),
		) === 0
	);
}

describe("lease creation order", () => {
	it("compareLeaseCreation is a total order on creation instant and id", () => {
		assertTotalOrder(compareLeaseCreation, leaseCreation, {
			equals: sameCreation,
		});
	});

	it("compareLeasesNewestFirst is a total order on creation instant and id", () => {
		assertTotalOrder(compareLeasesNewestFirst, leaseCreation, {
			equals: sameCreation,
		});
	});

	it("orders a whole second before its fractional successor", () => {
		const whole = { createdAt: "2026-01-01T00:00:00Z", id: "lease-a" };
		const fractional = { createdAt: "2026-01-01T00:00:00.5Z", id: "lease-a" };
		expect(compareLeaseCreation(whole, fractional)).toBe(-1);
		expect([whole, fractional].sort(compareLeasesNewestFirst)).toEqual([
			fractional,
			whole,
		]);
	});

	it("orders offset instants by the moment they name", () => {
		const offset = { createdAt: "2026-01-01T00:30:00+01:00", id: "lease-a" };
		const utc = { createdAt: "2026-01-01T00:00:00Z", id: "lease-a" };
		expect(compareLeaseCreation(offset, utc)).toBe(-1);
	});
});
